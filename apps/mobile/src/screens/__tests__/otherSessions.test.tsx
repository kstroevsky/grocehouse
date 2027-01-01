import { fireEvent, render, screen } from "@testing-library/react-native";
import { ApiRequestError, fetchOtherSessions, signOutOtherSessions } from "../../api";
import { HouseholdTransferScreen } from "../householdTransferScreen";

jest.mock("../../api", () => ({
  ApiRequestError: jest.requireActual("../../api/request").ApiRequestError,
  fetchOtherSessions: jest.fn(),
  signOutOtherSessions: jest.fn(),
}));

function open(authenticated = true) {
  render(<HouseholdTransferScreen authenticated={authenticated} memberId="alex" busy={false}
    message={null} error={null} resumeImportAvailable={false}
    onExport={jest.fn()} onImport={jest.fn()} onBack={jest.fn()} />);
}

const review = { count: 2, revision: "a".repeat(64) };
beforeEach(() => jest.clearAllMocks());

test("legacy access has no session sign-out control", () => {
  open(false);
  expect(screen.queryByLabelText("Check other sessions")).toBeNull();
});

test("checking and cancelling leave sessions alone until confirmed", async () => {
  open();
  jest.mocked(fetchOtherSessions).mockResolvedValue(review);
  fireEvent.press(screen.getByLabelText("Check other sessions"));
  fireEvent.press(await screen.findByLabelText("Keep sessions"));
  expect(signOutOtherSessions).not.toHaveBeenCalled();
  fireEvent.press(screen.getByLabelText("Check other sessions"));
  expect(await screen.findByText(/End 2 other sessions/)).toBeTruthy();
  fireEvent.press(screen.getByLabelText("Sign out my other sessions"));
  expect(await screen.findByText(/Signed out the reviewed sessions/)).toBeTruthy();
  expect(signOutOtherSessions).toHaveBeenCalledWith(review);
  expect(signOutOtherSessions).toHaveBeenCalledTimes(1);
});

test.each([new ApiRequestError("stale", 412), new Error("offline")])(
  "a rejected or interrupted sign-out requires a new review (%s)", async error => {
    open();
    jest.mocked(fetchOtherSessions).mockResolvedValueOnce(review).mockResolvedValueOnce({ ...review, count: 0 });
    jest.mocked(signOutOtherSessions).mockRejectedValueOnce(error);
    fireEvent.press(screen.getByLabelText("Check other sessions"));
    fireEvent.press(await screen.findByLabelText("Sign out my other sessions"));
    expect(await screen.findByText(/sessions changed|could not be confirmed/)).toBeTruthy();
    expect(screen.queryByLabelText("Sign out my other sessions")).toBeNull();
    fireEvent.press(screen.getByLabelText("Check other sessions"));
    expect(await screen.findByText(/no other active sessions/)).toBeTruthy();
    expect(signOutOtherSessions).toHaveBeenCalledTimes(1);
  },
);
