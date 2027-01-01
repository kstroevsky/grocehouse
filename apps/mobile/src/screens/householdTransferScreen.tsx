import { useEffect, useRef, useState } from "react";
import { endHouseholdMembership, ApiRequestError, fetchOtherSessions, signOutOtherSessions, type OtherSessionReview,
  cancelHouseholdInvitation, fetchHouseholdMembers, inviteHouseholdMember, type HouseholdMember, type PendingInvitation } from "../api";
import { StatusBar } from "expo-status-bar";
import { AppState, Pressable, ScrollView, Share, Text, TextInput, View } from "react-native";
import { Button } from "../ui/appControls";
import { styles } from "../ui/appStyles";

export function HouseholdTransferScreen(props: {
  memberId: string;
  authenticated?: boolean;
  canLeaveNow?(): Promise<boolean>;
  onLeft?(): Promise<void>;
  expiresAt?: string;
  busy: boolean;
  message: string | null;
  error: string | null;
  resumeImportAvailable: boolean;
  onExport(): void;
  onImport(): void;
  onBack(): void;
}) {
  const [members, setMembers] = useState<HouseholdMember[] | "loading" | "failed" | null>(null);
  const departurePending = useRef(false);
  const [removing, setRemoving] = useState<HouseholdMember | null>(null);
  const [name, setName] = useState("");
  const [pending, setPending] = useState<PendingInvitation | null>(null);
  const foregroundRevision = useRef(0);
  const [code, setCode] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const self = Array.isArray(members) && members.find(m => m.memberId === props.memberId);
  const busy = props.busy || saving || members === "loading";
  useEffect(() => {
    const subscription = AppState.addEventListener("change", state => {
      if (state !== "active") {
        // A late creation response must not reveal a code after the app resumes.
        foregroundRevision.current += 1;
        setCode(null);
      }
    });
    return () => {
      foregroundRevision.current += 1;
      departurePending.current = false;
      subscription.remove();
    };
  }, []);

  async function loadMembers() {
    setRemoving(null);
    setCode(null);
    setPending(null);
    setNotice(null);
    setMembers("loading");
    try {
      const result = await fetchHouseholdMembers();
      const current = result.find(member => member.memberId === props.memberId);
      setMembers(current ? result : "failed");
      if (current?.canInvite) setPending(current.pendingInvitation ?? null);
    } catch {
      setMembers("failed");
    }
  }

  async function confirmDeparture() {
    if (!removing || !self || busy || departurePending.current || !props.authenticated) return;
    departurePending.current = true;
    const leaving = removing.memberId === props.memberId;
    setSaving(true);
    setCode(null);
    setRemoving(null);
    setNotice(null);
    let submitted = false;
    try {
      if (leaving) {
        const allowed = await props.canLeaveNow?.();
        if (!departurePending.current) return;
        if (!props.onLeft || !allowed) {
          setNotice("Finish any receipt or transfer and resolve queued changes before leaving.");
          return;
        }
      }
      // After dispatch a confirmed departure must still sign out, even after navigation.
      submitted = true;
      await endHouseholdMembership(removing.memberId);
      if (leaving) await props.onLeft?.();
      else {
        setMembers(current => Array.isArray(current) ? current.filter(m => m.memberId !== removing.memberId) : current);
        setNotice(`${removing.displayName} no longer has household access.`);
      }
    } catch {
      if (!submitted) {
        setNotice("Could not check unfinished work on this device. No request was sent. Try again.");
        return;
      }
      setMembers(null);
      setNotice("Could not confirm membership. Reload members before trying again.");
    } finally {
      departurePending.current = false;
      setSaving(false);
    }
  }

  async function changeInvitation() {
    if (busy || !self || !self.canInvite) return;
    setSaving(true);
    setNotice(null);
    setCode(null);
    try {
      if (pending) {
        await cancelHouseholdInvitation(pending.id);
        setPending(null);
        setNotice("Invitation cancelled.");
      } else {
        const revision = foregroundRevision.current;
        const { code: secret, ...details } = await inviteHouseholdMember(name.trim());
        setPending(details);
        setName("");
        if (revision === foregroundRevision.current && AppState.currentState === "active") setCode(secret);
      }
    } catch {
      // A response can be lost after the server commits. Read the roster before another write.
      setMembers(null);
      setNotice("Could not confirm the change. Reload members to check for a pending invitation or a name already in use.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <View style={styles.screen}>
      <StatusBar style="dark" />
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.headerRow}>
          <View style={{ flex: 1, minWidth: 0, marginRight: 8 }}>
            <Text accessibilityRole="header" style={styles.title}>Household</Text>
            <Text style={styles.subtitle}>Manage access and transfer history</Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Back to Kitchen"
            style={[styles.linkButton, { alignItems: "center", flexShrink: 0, minWidth: 80 }]}
            onPress={props.onBack}
          >
            <Text style={styles.link}>Kitchen</Text>
          </Pressable>
        </View>

        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Household members</Text>
          {props.expiresAt ? <Text style={styles.note}>Your session expires {new Date(props.expiresAt).toLocaleString()}</Text> : null}
          {Array.isArray(members) ? members.map(member => (
            <View key={member.memberId}>
              <Text>{member.displayName}{member.memberId === props.memberId ? " (you)" : ""}{member.owner ? " · Owner" : ""}</Text>
              {props.authenticated && self && !removing && (
                self.owner && self.canInvite && member.memberId !== props.memberId
                  ? <Button secondary label={`Remove ${member.displayName}`} disabled={busy} onPress={() => setRemoving(member)} />
                  : member.memberId === props.memberId && self.canLeave
                    ? <Button secondary label="Leave household" disabled={busy} onPress={() => setRemoving(member)} />
                    : null
              )}
            </View>
          )) : null}
          {removing ? <View style={styles.identityCard}>
            <Text style={styles.itemName}>{removing.memberId === props.memberId ? "Leave this household?" : `Remove ${removing.displayName}?`}</Text>
            <Text style={styles.warningText}>All household sessions for this member will end. Purchases and meals stay in history. Offline data stays on devices and unsent changes may be lost.</Text>
            <Button label={removing.memberId === props.memberId ? "Confirm leaving" : "Confirm removal"}
              disabled={busy} onPress={() => void confirmDeparture()} />
            <Button secondary label="Keep membership" disabled={busy} onPress={() => setRemoving(null)} />
          </View> : null}
          {members === "failed" ? <Text accessibilityRole="alert" style={styles.error}>Could not load household members. Check your connection and try again.</Text> : null}
          <Button secondary label={members === "loading" ? "Loading members…" : members ? "Refresh members" : "Show members"}
            onPress={() => void loadMembers()} disabled={busy} />
          {notice ? <Text accessibilityRole="alert" style={styles.note}>{notice}</Text> : null}
          {self && self.canInvite && !removing ? (
            <View style={styles.identityCard}>
              {pending ? <>
                <Text style={styles.itemName}>Invitation for {pending.displayName}</Text>
                <Text style={styles.note}>Expires {new Date(pending.expiresAt).toLocaleString()}</Text>
                {code ? <>
                  <Text style={styles.warningText}>Share privately. Anyone with this code can join. It disappears if you switch apps, leave this screen or refresh.</Text>
                  <Text selectable>{code}</Text>
                  <Button label="Share invitation" disabled={busy} onPress={() => {
                    void Share.share({ message: code }).catch(() => setNotice("Could not open sharing. Select the code to copy it."));
                  }} />
                </> : <Text style={styles.note}>If you lost the code, cancel this invitation and create another.</Text>}
                <Button secondary label="Cancel invitation" disabled={busy} onPress={() => void changeInvitation()} />
              </> : <>
                <Text style={styles.itemName}>Invite a new member</Text>
                <Text style={styles.note}>They can see household history and photos and edit shared data. The code lasts 24 hours. Access lasts 30 days after joining.</Text>
                <TextInput accessibilityLabel="New member name" placeholder="Name" style={styles.amountInput}
                  maxLength={120} value={name} onChangeText={setName} editable={!busy} />
                <Button label="Create invitation" disabled={busy || !name.trim()} onPress={() => void changeInvitation()} />
              </>}
            </View>
          ) : null}
        </View>

        {props.authenticated ? <OtherSessions disabled={busy} /> : null}

        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Export</Text>
          <Text style={styles.note}>
            Choose a folder, then Grocehouse writes the archive in verified chunks. On Android, the shared storage root
            cannot be selected. Choose an existing subfolder or create one in the picker. If an export with pending
            receipt media was interrupted, choose a folder again to resume the saved input.
          </Text>
          <Button label="Export household archive" onPress={props.onExport} disabled={busy} />
        </View>

        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Import</Text>
          <Text style={styles.note}>
            Choose an archive for this household. Uploaded chunks can be retried without duplicating restored records.
          </Text>
          <Button
            label={props.resumeImportAvailable ? "Resume import" : "Import household archive"}
            onPress={props.onImport}
            disabled={busy}
          />
          {props.resumeImportAvailable ? (
            <Text style={styles.note}>A previous upload can continue from the chunks already received by the server.</Text>
          ) : null}
        </View>

        {props.message ? <Text selectable style={styles.success}>{props.message}</Text> : null}
        {props.error ? <Text style={styles.error}>{props.error}</Text> : null}
      </ScrollView>
    </View>
  );
}

function OtherSessions({ disabled }: { disabled: boolean }) {
  const [review, setReview] = useState<OtherSessionReview | null>(null);
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState("");
  async function check() {
    setWorking(true);
    setMessage("");
    try {
      const current = await fetchOtherSessions();
      if (current.count === 0) setMessage("You have no other active sessions in this household.");
      else setReview(current);
    } catch {
      setMessage("Could not check sessions. Connect to the server and try again.");
    } finally {
      setWorking(false);
    }
  }

  async function confirm() {
    if (!review || working) return;
    setWorking(true);
    try {
      await signOutOtherSessions(review);
      setMessage("Signed out the reviewed sessions. This session is still active.");
    } catch (error) {
      setMessage(error instanceof ApiRequestError && error.status === 412
        ? "Your sessions changed. Check again before signing out."
        : "Sign-out could not be confirmed. Check your sessions again.");
    } finally {
      setReview(null);
      setWorking(false);
    }
  }

  return (
    <View style={styles.card}>
      <Text style={styles.sectionTitle}>My other sessions</Text>
      <Text style={styles.note}>Only your access to this household is affected. Offline data stays on each phone.</Text>
      {review ? <>
        <Text style={styles.warningText}>End {review.count} other {review.count === 1 ? "session" : "sessions"}? This session stays active.</Text>
        <Button label="Sign out my other sessions" disabled={disabled || working} onPress={() => void confirm()} />
        <Button label="Keep sessions" secondary disabled={working} onPress={() => setReview(null)} />
      </> : <>
        {message ? <Text accessibilityLiveRegion="polite" style={styles.note}>{message}</Text> : null}
        <Button label="Check other sessions" secondary disabled={disabled || working} onPress={() => void check()} />
      </>}
      <Text style={styles.note}>If another phone uses this same token, ask the operator to revoke all access for your member account.</Text>
    </View>
  );
}
