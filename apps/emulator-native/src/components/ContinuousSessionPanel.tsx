import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import Slider from "@react-native-community/slider";
import { useTheme } from "../ThemeContext";
import type { ContinuousSession } from "../lib/useContinuousSession";
import type { SnapInputDeclaration } from "../lib/snapPayload";

/**
 * Session controls for a continuous snap.
 *
 * The inputs offered are the ones the envelope declares (§6.4). Nothing is
 * invented: a snap that declares no inputs gets no controls, because a control
 * for an event the program never reads is a lie about what the snap does.
 *
 * On-canvas controls, when a snap draws them, are the primary way to play —
 * this panel is the fallback for declared inputs the surface does not draw, and
 * the free-form field is the escape hatch for anything undeclared.
 */
export function ContinuousSessionPanel({
  session,
  inputs,
}: {
  session: ContinuousSession;
  inputs: readonly SnapInputDeclaration[];
}) {
  const { colors } = useTheme();
  const [custom, setCustom] = useState("");
  const [sent, setSent] = useState<string[]>([]);

  const live = session.status === "running" || session.status === "suspended";
  const last = session.checkpoints[session.checkpoints.length - 1];

  const sendCustom = () => {
    const name = custom.trim();
    if (!name) return;
    session.pressButton(name);
    setSent((prev) => (prev.includes(name) ? prev : [...prev, name].slice(-6)));
    setCustom("");
  };

  return (
    <View style={[styles.panel, { borderColor: colors.border, backgroundColor: colors.surface }]}>
      <View style={styles.row}>
        <Pressable
          style={[styles.action, { backgroundColor: live ? colors.inputBg : "#7C3AED" }]}
          onPress={() => void (live ? session.stop() : session.start())}
        >
          <Text style={[styles.actionText, { color: live ? colors.text : "#FFFFFF" }]}>
            {live ? "Stop" : "Start session"}
          </Text>
        </Pressable>
        <Text style={[styles.meta, { color: colors.textSecondary }]}>
          {session.status} · tick {session.tick} · {session.checkpoints.length} ckpt
        </Text>
      </View>

      {live && inputs.length > 0 ? (
        <View style={styles.controls}>
          {inputs.map((input) =>
            input.kind === "axis" ? (
              <View key={input.name} style={styles.axisRow}>
                <Text style={[styles.axisLabel, { color: colors.textSecondary }]}>
                  {input.label ?? input.name}
                </Text>
                <Slider
                  style={styles.slider}
                  minimumValue={-1}
                  maximumValue={1}
                  minimumTrackTintColor="#7C3AED"
                  onValueChange={(v: number) => session.moveAxis(input.name, v)}
                  // Snapping back to center on release matches a physical stick:
                  // a released axis reports zero, or the simulation keeps moving.
                  onSlidingComplete={() => session.moveAxis(input.name, 0)}
                />
              </View>
            ) : (
              <Pressable
                key={input.name}
                style={[styles.chip, { borderColor: colors.border, backgroundColor: colors.inputBg }]}
                // Press and release are reported separately so a program can
                // read a held button, not just an edge.
                onPressIn={() => session.setButton(input.name, true)}
                onPressOut={() => session.setButton(input.name, false)}
              >
                <Text style={[styles.chipText, { color: colors.text }]}>
                  {input.label ?? input.name}
                </Text>
              </Pressable>
            ),
          )}
        </View>
      ) : null}

      {live ? (
        <View style={styles.row}>
          <TextInput
            style={[styles.customInput, { borderColor: colors.border, backgroundColor: colors.inputBg, color: colors.text }]}
            value={custom}
            onChangeText={setCustom}
            onSubmitEditing={sendCustom}
            placeholder="event name"
            placeholderTextColor={colors.textSecondary}
            autoCapitalize="none"
            autoCorrect={false}
          />
          <Pressable
            style={[styles.chip, { borderColor: colors.border, backgroundColor: colors.inputBg }]}
            onPress={sendCustom}
          >
            <Text style={[styles.chipText, { color: colors.text }]}>Send</Text>
          </Pressable>
        </View>
      ) : null}

      {sent.length > 0 ? (
        <Text style={[styles.meta, { color: colors.textSecondary }]}>
          sent: {sent.join(" · ")}
        </Text>
      ) : null}

      {last ? (
        <Text style={[styles.meta, { color: colors.textSecondary }]}>
          last checkpoint {last.tickStart}–{last.tickEnd} · {last.stateWrites} writes ·{" "}
          {last.inputEvents} inputs · root {last.finalSessionRoot}
        </Text>
      ) : null}

      {session.error ? <Text style={styles.error}>{session.error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    padding: 10,
    gap: 8,
  },
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  action: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8 },
  actionText: { fontSize: 13, fontWeight: "600" },
  meta: { fontSize: 11, flexShrink: 1 },
  controls: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipText: { fontSize: 12, fontWeight: "600" },
  axisRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  axisLabel: { fontSize: 11 },
  slider: { width: 130, height: 28 },
  customInput: {
    flex: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 12,
  },
  error: { fontSize: 11, color: "#DC2626" },
});
