import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { AppState, Share } from "react-native";
import { endHouseholdMembership, cancelHouseholdInvitation, fetchHouseholdMembers, inviteHouseholdMember } from "../../api";
import { HouseholdTransferScreen } from "../householdTransferScreen";

jest.mock("../../api", () => ({
  fetchHouseholdMembers: jest.fn(),
  endHouseholdMembership: jest.fn(),
  inviteHouseholdMember: jest.fn(),
  cancelHouseholdInvitation: jest.fn(),
}));

const member = { memberId: "sam", displayName: "Sam" };
const owner = { memberId: "alex", displayName: "Alex", owner: true, canInvite: true };
const pending = { id: "guest", displayName: "Lee", expiresAt: "2030-01-02T00:00:00.000Z" };
const code = "invite_" + "a".repeat(43);

function open(memberId: string) {
  const view = render(<HouseholdTransferScreen memberId={memberId} busy={false} message={null} error={null}
    resumeImportAvailable={false} onExport={jest.fn()} onImport={jest.fn()} onBack={jest.fn()} />);
  fireEvent.press(screen.getByLabelText("Show members"));
  return view;
}

const initialState = AppState.currentState;
beforeEach(() => { AppState.currentState = "active"; });

afterEach(() => {
  AppState.currentState = initialState;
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

test.each(["inactive", "resumed", "already visible"] as const)(
  "invitation stays hidden after the app loses focus (%s)", async phase => {
    jest.mocked(fetchHouseholdMembers).mockResolvedValueOnce([owner]);
    let finish!: () => void;
    const response = new Promise<typeof pending & { code: string }>(resolve => {
      finish = () => resolve({ ...pending, code });
    });
    jest.mocked(inviteHouseholdMember).mockReturnValueOnce(response);
    open(owner.memberId);
    fireEvent.changeText(await screen.findByLabelText("New member name"), "Lee");
    fireEvent.press(screen.getByLabelText("Create invitation"));
    const change = jest.mocked(AppState.addEventListener).mock.calls.find(([event]) => event === "change")![1];
    if (phase === "already visible") {
      await act(async () => { finish(); });
      expect(screen.getByText(code)).toBeTruthy();
    }
    act(() => {
      AppState.currentState = phase === "inactive" ? "inactive" : "background";
      change(AppState.currentState);
    });
    if (phase === "resumed") {
      act(() => { AppState.currentState = "active"; change("active"); });
    }
    if (phase !== "already visible") await act(async () => { finish(); });
    expect(screen.getByText("Invitation for Lee")).toBeTruthy();
    expect(screen.queryByText(code)).toBeNull();
    expect(screen.queryByLabelText("Share invitation")).toBeNull();
    expect(screen.getByLabelText("Cancel invitation")).toBeEnabled();
  },
);

test("returning to Household cannot reveal a code from the previous screen", async () => {
  jest.mocked(fetchHouseholdMembers).mockResolvedValueOnce([owner])
    .mockResolvedValueOnce([{ ...owner, pendingInvitation: pending }]);
  let finish!: () => void;
  jest.mocked(inviteHouseholdMember).mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ ...pending, code });
  }));
  const first = open(owner.memberId);
  fireEvent.changeText(await screen.findByLabelText("New member name"), "Lee");
  fireEvent.press(screen.getByLabelText("Create invitation"));
  first.unmount();
  open(owner.memberId);
  expect(await screen.findByText("Invitation for Lee")).toBeTruthy();
  await act(async () => { finish(); });
  expect(screen.queryByText(code)).toBeNull();
  expect(screen.queryByLabelText("Share invitation")).toBeNull();
  expect(screen.getByLabelText("Cancel invitation")).toBeEnabled();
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

test("owner removal requires confirmation and leaves the owner in the household", async () => {
  jest.mocked(fetchHouseholdMembers).mockResolvedValueOnce([owner, member]);
  render(<HouseholdTransferScreen authenticated memberId={owner.memberId} busy={false}
    message={null} error={null} resumeImportAvailable={false}
    onExport={jest.fn()} onImport={jest.fn()} onBack={jest.fn()} />);
  fireEvent.press(screen.getByLabelText("Show members"));
  fireEvent.press(await screen.findByLabelText("Remove Sam"));
  expect(screen.queryByLabelText("Leave household")).toBeNull();
  fireEvent.press(screen.getByLabelText("Keep membership"));
  expect(endHouseholdMembership).not.toHaveBeenCalled();
  fireEvent.press(screen.getByLabelText("Remove Sam"));
  fireEvent.press(screen.getByLabelText("Confirm removal"));
  expect(await screen.findByText("Sam no longer has household access.")).toBeTruthy();
  expect(endHouseholdMembership).toHaveBeenCalledWith(member.memberId);
  expect(screen.queryByLabelText("Remove Sam")).toBeNull();
  expect(screen.getByText("Alex (you) · Owner")).toBeTruthy();
});

test("leaving waits for local work and signs out only after confirmed departure", async () => {
  jest.mocked(fetchHouseholdMembers).mockResolvedValue([owner, { ...member, canLeave: true }]);
  const check = jest.fn().mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("SQLite busy")).mockResolvedValue(true);
  const onLeft = jest.fn(async () => {});
  jest.mocked(endHouseholdMembership).mockRejectedValueOnce(new Error("response lost")).mockResolvedValueOnce(undefined);
  render(<HouseholdTransferScreen authenticated memberId={member.memberId} busy={false}
    message={null} error={null} resumeImportAvailable={false} canLeaveNow={check} onLeft={onLeft}
    onExport={jest.fn()} onImport={jest.fn()} onBack={jest.fn()} />);
  fireEvent.press(screen.getByLabelText("Show members"));
  async function leave() {
    fireEvent.press(await screen.findByLabelText("Leave household"));
    await act(async () => { fireEvent.press(screen.getByLabelText("Confirm leaving")); });
  }
  await leave();
  expect(await screen.findByText(/resolve queued changes/)).toBeTruthy();
  expect(endHouseholdMembership).not.toHaveBeenCalled();
  await leave();
  expect(await screen.findByText(/No request was sent/)).toBeTruthy();
  expect(endHouseholdMembership).not.toHaveBeenCalled();
  await leave();
  expect(await screen.findByText(/Could not confirm membership/)).toBeTruthy();
  expect(onLeft).not.toHaveBeenCalled();
  expect(screen.queryByLabelText("Confirm leaving")).toBeNull();
  fireEvent.press(screen.getByLabelText("Show members"));
  await leave();
  await waitFor(() => expect(onLeft).toHaveBeenCalledTimes(1));
  expect(endHouseholdMembership).toHaveBeenLastCalledWith(member.memberId);
});

test.each(["before", "after"])("navigation %s departure dispatch respects the server outcome", async phase => {
  jest.mocked(fetchHouseholdMembers).mockResolvedValueOnce([owner, { ...member, canLeave: true }]);
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const check = jest.fn(async () => {
    if (phase === "before") await gate;
    return true;
  });
  jest.mocked(endHouseholdMembership).mockImplementation(() => gate);
  const onLeft = jest.fn(async () => {});
  const view = render(<HouseholdTransferScreen authenticated memberId={member.memberId} busy={false}
    message={null} error={null} resumeImportAvailable={false} canLeaveNow={check} onLeft={onLeft}
    onExport={jest.fn()} onImport={jest.fn()} onBack={jest.fn()} />);
  fireEvent.press(screen.getByLabelText("Show members"));
  fireEvent.press(await screen.findByLabelText("Leave household"));
  fireEvent.press(screen.getByLabelText("Confirm leaving"));
  expect(check).toHaveBeenCalledTimes(1);
  if (phase === "after") await waitFor(() => expect(endHouseholdMembership).toHaveBeenCalledTimes(1));
  expect(onLeft).not.toHaveBeenCalled();
  view.unmount();
  await act(async () => { finish(); });
  const sent = phase === "after" ? 1 : 0;
  expect(endHouseholdMembership).toHaveBeenCalledTimes(sent);
  expect(onLeft).toHaveBeenCalledTimes(sent);
});
