import * as SecureStore from "expo-secure-store";
import { requestResponseJson } from "../../api/request";
import {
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
