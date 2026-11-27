import { useState } from "react";
import { ActivityIndicator, StyleSheet, Text, TextInput, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import { Button } from "../ui/appControls";

interface SessionScreenProps {
  loading: boolean;
  busy: boolean;
  error: string | null;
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
        ) : (
          <>
            <Text style={styles.note}>Paste a household session token issued by the Grocehouse operator.</Text>
            <TextInput
              accessibilityLabel="Household session token"
              autoCapitalize="none"
              autoCorrect={false}
              editable={!props.busy}
              onChangeText={setToken}
              placeholder="Session token"
              secureTextEntry
              style={styles.input}
              value={token}
            />
            {props.error ? <Text accessibilityRole="alert" style={styles.error}>{props.error}</Text> : null}
            <Button
              label="Connect"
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
