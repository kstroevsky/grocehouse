import * as SecureStore from "expo-secure-store";
import { ApiRequestError, requestResponseJson } from "../../api/request";
import {
  clearMobileSession,
  installMobileSession,
  loadMobileSession,
  revokeAndClearMobileSession,
} from "../mobileSession";

jest.mock("expo-secure-store", () => ({
  getItemAsync: jest.fn(),
  setItemAsync: jest.fn(),
  deleteItemAsync: jest.fn(),
}));

jest.mock("../../api/request", () => ({
  ...jest.requireActual("../../api/request"),
  API_BASE: "https://grocehouse.test",
  requestResponseJson: jest.fn(),
}));

beforeEach(() => {
  jest.clearAllMocks();
});

test("install validates a bearer session before persisting server-derived identity", async () => {
  jest.mocked(requestResponseJson).mockResolvedValue({
    householdId: "household:one",
    memberId: "member:one",
  });

  const session = await installMobileSession(" token-one ");

  expect(requestResponseJson).toHaveBeenCalledWith("https://grocehouse.test/session", {
    headers: { authorization: "Bearer token-one" },
  });
  expect(session).toEqual({
    token: "token-one",
    householdId: "household:one",
    memberId: "member:one",
  });
  expect(SecureStore.setItemAsync).toHaveBeenCalledWith(
    "grocehouse.household-session.v1",
    JSON.stringify(session),
  );
});

test("load removes malformed secure session records", async () => {
  jest.mocked(SecureStore.getItemAsync).mockResolvedValue('{"token":"missing-identity"}');

  await expect(loadMobileSession()).resolves.toBeNull();
  expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith("grocehouse.household-session.v1");
});

test("clear removes the persisted secure session without a server request", async () => {
  await clearMobileSession();

  expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith("grocehouse.household-session.v1");
  expect(requestResponseJson).not.toHaveBeenCalled();
});

test("load revalidates a persisted session before returning server-derived identity", async () => {
  jest.mocked(SecureStore.getItemAsync).mockResolvedValue(JSON.stringify({
    token: "token-restored",
    householdId: "household:stale",
    memberId: "member:stale",
  }));
  jest.mocked(requestResponseJson).mockResolvedValue({
    householdId: "household:restored",
    memberId: "member:restored",
  });

  await expect(loadMobileSession()).resolves.toEqual({
    token: "token-restored",
    householdId: "household:restored",
    memberId: "member:restored",
  });
  expect(requestResponseJson).toHaveBeenCalledWith("https://grocehouse.test/session", {
    headers: { authorization: "Bearer token-restored" },
  });
  expect(SecureStore.setItemAsync).toHaveBeenCalledWith(
    "grocehouse.household-session.v1",
    JSON.stringify({
      token: "token-restored",
      householdId: "household:restored",
      memberId: "member:restored",
    }),
  );
});

test("load removes a persisted session rejected as invalid or expired", async () => {
  jest.mocked(SecureStore.getItemAsync).mockResolvedValue(JSON.stringify({
    token: "token-revoked",
    householdId: "household:one",
    memberId: "member:one",
  }));
  jest.mocked(requestResponseJson).mockRejectedValue(new ApiRequestError("invalid or expired", 401));

  await expect(loadMobileSession()).resolves.toBeNull();
  expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith("grocehouse.household-session.v1");
});

test("load preserves a persisted session when validation fails without an auth rejection", async () => {
  const failure = new Error("offline");
  jest.mocked(SecureStore.getItemAsync).mockResolvedValue(JSON.stringify({
    token: "token-offline",
    householdId: "household:one",
    memberId: "member:one",
  }));
  jest.mocked(requestResponseJson).mockRejectedValue(failure);

  await expect(loadMobileSession()).rejects.toBe(failure);
  expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
});

test("logout clears the local credential even when server revocation fails", async () => {
  const failure = new Error("offline");
  jest.mocked(requestResponseJson).mockRejectedValue(failure);

  await expect(revokeAndClearMobileSession({
    token: "token-two",
    householdId: "household:two",
    memberId: "member:two",
  })).rejects.toBe(failure);
  expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith("grocehouse.household-session.v1");
});

const boundedSession = {
  token: "offline-test-token",
  householdId: "household:one",
  memberId: "member:one",
  expiresAt: "2099-01-01T00:00:00.000Z",
  apiBase: "https://grocehouse.test",
};

test("offline startup requires explicit opt-in and a previously validated, unexpired session", async () => {
  const { householdId, memberId, expiresAt } = boundedSession;
  jest.mocked(requestResponseJson).mockResolvedValueOnce({ householdId, memberId, expiresAt });
  await installMobileSession(boundedSession.token);
  const stored = jest.mocked(SecureStore.setItemAsync).mock.calls[0]![1];
  expect(JSON.parse(stored)).toEqual(boundedSession);
  jest.mocked(SecureStore.getItemAsync).mockResolvedValue(stored);
  const failure = new TypeError("Network request failed");
  jest.mocked(requestResponseJson).mockRejectedValue(failure);
  await expect(loadMobileSession()).rejects.toBe(failure);
  await expect(loadMobileSession(true)).resolves.toEqual(boundedSession);
  await expect(installMobileSession("new-token")).rejects.toBe(failure);
});

test.each([undefined, "invalid", "2020-01-01T00:00:00.000Z"])(
  "offline startup rejects stored expiry %s", async (expiresAt) => {
    jest.mocked(SecureStore.getItemAsync).mockResolvedValue(JSON.stringify({ ...boundedSession, expiresAt }));
    const failure = new TypeError("Network request failed");
    jest.mocked(requestResponseJson).mockRejectedValue(failure);
    await expect(loadMobileSession(true)).rejects.toBe(failure);
  },
);

test("offline opt-in cannot override server rejection, malformed responses or endpoint changes", async () => {
  jest.mocked(SecureStore.getItemAsync).mockResolvedValue(JSON.stringify(boundedSession));
  jest.mocked(requestResponseJson).mockRejectedValueOnce(new ApiRequestError("revoked", 401));
  await expect(loadMobileSession(true)).resolves.toBeNull();
  expect(SecureStore.deleteItemAsync).toHaveBeenCalledTimes(1);
  jest.mocked(requestResponseJson).mockRejectedValueOnce(new ApiRequestError("forbidden", 403));
  await expect(loadMobileSession(true)).rejects.toThrow("forbidden");
  jest.mocked(requestResponseJson).mockResolvedValueOnce({});
  await expect(loadMobileSession(true)).rejects.toThrow("Invalid household session response");
  jest.mocked(SecureStore.getItemAsync).mockResolvedValue(JSON.stringify({ ...boundedSession, apiBase: "https://other.test" }));
  await expect(loadMobileSession(true)).resolves.toBeNull();
  expect(requestResponseJson).toHaveBeenCalledTimes(3);
});
