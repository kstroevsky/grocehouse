import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { Share } from "react-native";
import { cancelHouseholdInvitation, fetchHouseholdMembers, inviteHouseholdMember } from "../../api";
import { HouseholdTransferScreen } from "../householdTransferScreen";

jest.mock("../../api", () => ({
  fetchHouseholdMembers: jest.fn(),
  inviteHouseholdMember: jest.fn(),
  cancelHouseholdInvitation: jest.fn(),
}));

const member = { memberId: "sam", displayName: "Sam" };
const owner = { memberId: "alex", displayName: "Alex", owner: true, canInvite: true };
const pending = { id: "guest", displayName: "Lee", expiresAt: "2030-01-02T00:00:00.000Z" };
const code = "invite_" + "a".repeat(43);

function open(memberId: string) {
  render(<HouseholdTransferScreen memberId={memberId} busy={false} message={null} error={null}
    resumeImportAvailable={false} onExport={jest.fn()} onImport={jest.fn()} onBack={jest.fn()} />);
  fireEvent.press(screen.getByLabelText("Show members"));
}

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

test("members see the owner without inheriting their invitation controls", async () => {
  jest.mocked(fetchHouseholdMembers).mockResolvedValueOnce([owner, member]);
  open(member.memberId);
  expect(await screen.findByText("Alex · Owner")).toBeTruthy();
  expect(screen.queryByLabelText("Create invitation")).toBeNull();
});

test("the owner creates and explicitly shares a code, then cancels the exact invitation", async () => {
  jest.mocked(fetchHouseholdMembers).mockResolvedValueOnce([owner, member]);
  jest.mocked(inviteHouseholdMember).mockResolvedValueOnce({ ...pending, code });
  jest.mocked(cancelHouseholdInvitation).mockResolvedValueOnce(undefined);
  const share = jest.spyOn(Share, "share").mockResolvedValue({ action: Share.sharedAction });
  open(owner.memberId);
  expect(await screen.findByLabelText("Create invitation")).toBeDisabled();
  fireEvent.changeText(screen.getByLabelText("New member name"), " Lee ");
  fireEvent.press(screen.getByLabelText("Create invitation"));
  expect(await screen.findByText(code)).toBeTruthy();
  expect(inviteHouseholdMember).toHaveBeenCalledWith("Lee");
  expect(share).not.toHaveBeenCalled();
  fireEvent.press(screen.getByLabelText("Share invitation"));
  expect(share).toHaveBeenCalledWith({ message: code });
  fireEvent.press(screen.getByLabelText("Cancel invitation"));
  expect(await screen.findByText("Invitation cancelled.")).toBeTruthy();
  expect(cancelHouseholdInvitation).toHaveBeenCalledWith(pending.id);
  expect(screen.queryByText(code)).toBeNull();
});

test("a lost response requires a refresh and exposes only pending details", async () => {
  jest.mocked(fetchHouseholdMembers).mockResolvedValueOnce([owner])
    .mockResolvedValueOnce([{ ...owner, pendingInvitation: pending }]);
  jest.mocked(inviteHouseholdMember).mockRejectedValueOnce(new Error("lost reply"));
  open(owner.memberId);
  fireEvent.changeText(await screen.findByLabelText("New member name"), "Lee");
  fireEvent.press(screen.getByLabelText("Create invitation"));
  await waitFor(() => expect(screen.getByLabelText("Show members")).toBeEnabled());
  fireEvent.press(screen.getByLabelText("Show members"));
  expect(await screen.findByText("Invitation for Lee")).toBeTruthy();
  expect(screen.queryByLabelText("Share invitation")).toBeNull();
  expect(screen.queryByLabelText("Create invitation")).toBeNull();
  expect(inviteHouseholdMember).toHaveBeenCalledTimes(1);
});
