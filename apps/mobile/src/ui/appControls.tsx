import { Pressable, Text } from "react-native";
import { styles } from "./appStyles";

export function Button(props: { label: string; onPress: () => void; secondary?: boolean; disabled?: boolean }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      style={[styles.button, props.secondary && styles.buttonSecondary, props.disabled && styles.buttonDisabled]}
    >
      <Text style={[styles.buttonText, props.secondary && styles.buttonTextSecondary]}>{props.label}</Text>
    </Pressable>
  );
}

export function SmallButton(props: { label: string; text: string; onPress: () => void; disabled?: boolean }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      style={[styles.smallButton, props.disabled && styles.buttonDisabled]}
    >
      <Text style={styles.smallButtonText}>{props.text}</Text>
    </Pressable>
  );
}
