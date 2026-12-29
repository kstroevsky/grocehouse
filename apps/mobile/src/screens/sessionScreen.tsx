import { useState } from "react";
import { ActivityIndicator, StyleSheet, Text, TextInput, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import { Button } from "../ui/appControls";

interface SessionScreenProps {
  loading: boolean;
  busy: boolean;
  error: string | null;
  invitation: { householdName: string; memberName: string } | null;
  interruptedJoin: boolean;
  onRetrySaved?(): void;
  onCancel(): void;
  onConnect(token: string): void;
}

export function SessionScreen(props: SessionScreenProps) {
  const [token, setToken] = useState("");

  return (
    <View style={styles.screen}>
      <StatusBar style="dark" />
      <View style={styles.card}>
        <Text accessibilityRole="header" style={styles.title}>Connect household</Text>
        {props.loading ? (
          <View style={styles.loadingRow}>
            <ActivityIndicator />
            <Text style={styles.note}>Loading saved session…</Text>
          </View>
        ) : props.interruptedJoin && props.onRetrySaved ? (
          <>
            <Text style={styles.note}>Your previous join could not be confirmed. Retry online to check whether it succeeded.</Text>
            <Text style={styles.note}>Cancel asks the server to end this phone’s access. If the code was never used, you can enter it again.</Text>
            {props.error ? <Text accessibilityRole="alert" style={styles.error}>{props.error}</Text> : null}
            <Button label="Retry saved session" onPress={props.onRetrySaved} disabled={props.busy} />
            <Button secondary label="Cancel join" onPress={props.onCancel} disabled={props.busy} />
          </>
        ) : props.invitation ? (
          <>
            <Text style={styles.note}>Join {props.invitation.householdName} as {props.invitation.memberName}?</Text>
            <Text style={styles.note}>Members share purchases, receipt photos and pantry changes. Only join if this is your household and name.</Text>
            {props.error ? <Text accessibilityRole="alert" style={styles.error}>{props.error}</Text> : null}
            {props.error ? (
              <Text style={styles.note}>Retry to reconnect. Cancel asks the server to end this phone’s session if joining succeeded.</Text>
            ) : null}
            <Button label="Join household" disabled={props.busy} onPress={() => props.onConnect("")} />
            <Button secondary label="Cancel" disabled={props.busy} onPress={() => { setToken(""); props.onCancel(); }} />
          </>
        ) : (
          <>
            {props.onRetrySaved ? (
              <Button label="Retry saved session" onPress={props.onRetrySaved} disabled={props.busy} />
            ) : null}
            <Text style={styles.note}>Paste an invitation code from your household owner or a session token from the operator.</Text>
            <TextInput
              accessibilityLabel="Household session token"
              autoCapitalize="none"
              autoCorrect={false}
              editable={!props.busy}
              onChangeText={setToken}
              placeholder="Invitation code or session token"
              secureTextEntry
              style={styles.input}
              value={token}
            />
            {props.error ? <Text accessibilityRole="alert" style={styles.error}>{props.error}</Text> : null}
            <Button
              label={token.trim().startsWith("invite_") ? "Review invitation" : "Connect"}
              disabled={props.busy || !token.trim()}
              onPress={() => props.onConnect(token)}
            />
          </>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    justifyContent: "center",
    padding: 24,
    backgroundColor: "#f7f7f2",
  },
  card: {
    gap: 16,
    borderRadius: 16,
    padding: 20,
    backgroundColor: "white",
  },
  title: {
    fontSize: 26,
    fontWeight: "700",
  },
  note: {
    fontSize: 16,
    lineHeight: 22,
  },
  loadingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  input: {
    minHeight: 48,
    borderWidth: 1,
    borderColor: "#a8a8a0",
    borderRadius: 10,
    paddingHorizontal: 12,
    fontSize: 16,
  },
  error: {
    color: "#a00",
    lineHeight: 20,
  },
});
