import type { SnapPayload } from "@farcaster/snap";
import { encodePayload } from "@farcaster/snap/server";
import {
  SnapVM,
  loadComputeModule,
  SYSCALL,
  jsonToSnapValue,
  snapNull,
  snapString,
  snapI64,
  type SnapValue,
} from "@farcaster/snap-compute";
import * as SecureStore from "expo-secure-store";
import * as Linking from "expo-linking";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import {
  SnapCard,
  type SnapActionHandlers,
  type SnapPage,
} from "@farcaster/snap/react-native";
import { ContinuousSessionPanel } from "./components/ContinuousSessionPanel";
import {
  isContinuousCompute,
  useContinuousSession,
} from "./lib/useContinuousSession";
import { ThemeProvider, useTheme } from "./ThemeContext";
import { SNAP_UPSTREAM_ACCEPT } from "./lib/snapUpstreamConstants";
import {
  coerceUpstreamUrlToMatchCurrentSnap,
  toAbsoluteSnapTarget,
} from "./lib/snapUrl";
import { parseSnapPayload, type SnapPageResponse } from "./lib/snapPayload";

function formatValidationIssues(
  issues: readonly { path?: PropertyKey[]; message: string }[],
): string {
  return issues
    .map((i) => {
      const p =
        i.path && i.path.length > 0 ? i.path.map(String).join(".") : "(root)";
      return `${p}: ${i.message}`;
    })
    .join("\n");
}

/** Upstream may return 400 JSON `{ error, issues? }` from `payloadToResponse` (GET or POST). */
function formatUpstreamSnapFailure(
  json: unknown,
  status: number,
  method: "GET" | "POST",
): string {
  if (status === 400 && json && typeof json === "object") {
    const o = json as {
      error?: string;
      issues?: readonly { path?: PropertyKey[]; message: string }[];
    };
    if (Array.isArray(o.issues) && o.issues.length > 0) {
      const base = o.error ?? "Invalid snap page";
      return `${base}\n${formatValidationIssues(o.issues)}`;
    }
    if (typeof o.error === "string" && o.error.length > 0) {
      return o.error;
    }
  }
  return `${method} failed (${status})`;
}

function parseUserFid(raw: string): number {
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
    return 3;
  }
  return n;
}

const DEFAULT_SNAP_URL = "";

/**
 * Normalize user input to a valid snap URL.
 * Accepts full URLs or bare `host:port` / `:port` / port-only shorthand.
 */
function normalizeSnapUrl(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;

  // Bare port number → localhost
  if (/^\d{1,5}$/.test(t)) {
    const p = Number.parseInt(t, 10);
    if (p < 1 || p > 65535) return null;
    return `http://localhost:${p}/`;
  }

  // :port shorthand → localhost
  if (/^:\d{1,5}(\/.*)?$/.test(t)) {
    return normalizeSnapUrl(`http://localhost${t}`);
  }

  // host:port without protocol → add http://
  if (/^[a-zA-Z0-9._-]+:\d{1,5}(\/.*)?$/.test(t)) {
    return normalizeSnapUrl(`http://${t}`);
  }

    // Full URL
    try {
      const url = new URL(t);
      if (!/^https?:$/i.test(url.protocol)) return null;
      // Normalize bare-origin URLs to `${origin}/`, but keep ?query / #hash (POST navigates with ?view=…).
      if (url.pathname === "" || url.pathname === "/") {
        if (url.search !== "" || url.hash !== "") {
          return url.href;
        }
        return `${url.origin}/`;
      }
      return url.href;
  } catch {
    return null;
  }
}

/**
 * Stale preview: normalized URL input differs from the normalized loaded snap URL.
 */
function urlDiffersFromLoadedSnap(
  urlInput: string,
  currentSourceUrl: string | null,
): boolean {
  if (!currentSourceUrl) return false;
  const a = normalizeSnapUrl(urlInput);
  const b = normalizeSnapUrl(currentSourceUrl);
  if (!a || !b) return false;
  return a !== b;
}

// ─── URL history (AsyncStorage) ─────────────────────

const URL_HISTORY_KEY = "snap_emulator_url_history";
const URL_HISTORY_MAX = 10;

async function loadUrlHistory(): Promise<string[]> {
  try {
    const raw = await SecureStore.getItemAsync(URL_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((s): s is string => typeof s === "string")
      : [];
  } catch {
    return [];
  }
}

async function saveUrlToHistory(url: string): Promise<string[]> {
  const history = await loadUrlHistory();
  const filtered = history.filter((u) => u !== url);
  const next = [url, ...filtered].slice(0, URL_HISTORY_MAX);
  await SecureStore.setItemAsync(URL_HISTORY_KEY, JSON.stringify(next));
  return next;
}

function isComputeSnap(snap: SnapPageResponse | null): boolean {
  return snap != null && snap.compute != null && typeof snap.compute.bytecode === "string";
}

/**
 * A compute snap that renders through the request/response path.
 *
 * A continuous snap must not be run this way: its entrypoint is `tick`, whose
 * signature is `(tick, dt, inputs)`, so calling it with `("get", {}, 0)` traps
 * on the first argument that is the wrong type. Its frames come from the
 * session loop instead.
 */
function isFiniteComputeSnap(snap: SnapPageResponse | null): boolean {
  return isComputeSnap(snap) && !isContinuousCompute(snap!.compute);
}

function createSyscallHandler(
  fid: number,
  localStore: Record<string, unknown>,
  sharedStore: Record<string, unknown>,
): (index: number, args: SnapValue[]) => SnapValue {
  return (index, args) => {
    switch (index) {
      case SYSCALL.SELF_FID: return snapI64(BigInt(fid));
      case SYSCALL.UI_RENDER: return snapNull();
      case SYSCALL.FARCASTER_TIMESTAMP: return snapI64(BigInt(Math.floor(Date.now() / 1000) - 1609459200));
      case SYSCALL.STATE_GET: {
        const key = args[0]?.type === "string" ? args[0].value : "";
        return (localStore[key] as SnapValue) ?? snapNull();
      }
      case SYSCALL.STATE_SET: {
        const key = args[0]?.type === "string" ? args[0].value : "";
        localStore[key] = args[1];
        return snapNull();
      }
      case SYSCALL.SHARED_GET: {
        const key = args[0]?.type === "string" ? args[0].value : "";
        return (sharedStore[key] as SnapValue) ?? snapNull();
      }
      case SYSCALL.SHARED_SET: {
        const key = args[0]?.type === "string" ? args[0].value : "";
        sharedStore[key] = args[1];
        return snapNull();
      }
      case SYSCALL.SHARED_COUNT: {
        const key = args[0]?.type === "string" ? args[0].value : "";
        return snapI64(BigInt(sharedStore[key] != null ? 1 : 0));
      }
      default: return snapNull();
    }
  };
}

function AppContent() {
  const { mode, colors, toggleMode } = useTheme();
  const [urlInput, setUrlInput] = useState("");
  const [urlHistory, setUrlHistory] = useState<string[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [fidInput, setFidInput] = useState("3");
  const [snap, setSnap] = useState<SnapPageResponse | null>(null);
  const [currentSourceUrl, setCurrentSourceUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [snapHeight, setSnapHeight] = useState<number | null>(null);
  const localStateRef = useRef<Record<string, Record<string, unknown>>>({});
  const sharedStateRef = useRef<Record<string, Record<string, unknown>>>({});

  const continuousCompute = isContinuousCompute(snap?.compute)
    ? snap!.compute!
    : null;
  const continuous = useContinuousSession(
    continuousCompute,
    parseUserFid(fidInput),
    currentSourceUrl,
    localStateRef.current[currentSourceUrl ?? ""] ??
      (localStateRef.current[currentSourceUrl ?? ""] = {}),
  );

  useEffect(() => {
    loadUrlHistory().then((history) => {
      setUrlHistory(history);
      if (history.length > 0) setUrlInput(history[0]!);
      setHistoryLoaded(true);
    });
  }, []);

  const handleLoad = useCallback(async () => {
    const url = normalizeSnapUrl(urlInput);
    if (!url) {
      setError("Enter a valid URL (or just a port number)");
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const res = await fetch(url, {
        headers: { Accept: SNAP_UPSTREAM_ACCEPT },
      });
      const text = await res.text();
      let json: unknown;
      try {
        json = JSON.parse(text) as unknown;
      } catch {
        throw new Error("Response is not JSON");
      }
      if (!res.ok) {
        throw new Error(formatUpstreamSnapFailure(json, res.status, "GET"));
      }

      const parsed = parseSnapPayload(json);
      const snapUrl = new URL(url).href;
      setCurrentSourceUrl(snapUrl);
      saveUrlToHistory(url).then(setUrlHistory);

      if (isFiniteComputeSnap(parsed)) {
        try {
          // Rejects bytecode whose header disagrees with the envelope (§3.4).
          const { module: mod } = loadComputeModule(parsed.compute!);
          const fid = parseUserFid(fidInput);
          if (!localStateRef.current[snapUrl]) localStateRef.current[snapUrl] = {};
          if (!sharedStateRef.current[snapUrl]) sharedStateRef.current[snapUrl] = {};
          const handler = createSyscallHandler(fid, localStateRef.current[snapUrl]!, sharedStateRef.current[snapUrl]!);
          const vm = new SnapVM(mod, { gasLimit: parsed.compute!.gas_limit ?? 500000, syscallHandler: handler });
          const result = await vm.execute(parsed.compute!.entrypoint ?? "main", [snapString("get"), { type: "map", value: new Map() }, snapI64(0)]);
          if (result.success && result.renderedUi != null) {
            setSnap({ ...parsed, ui: result.renderedUi as SnapPageResponse["ui"] });
          } else {
            setSnap(parsed);
            if (result.error) setError(`VM: ${result.error}`);
          }
        } catch (vmErr) {
          setSnap(parsed);
          setError(`VM init: ${vmErr instanceof Error ? vmErr.message : String(vmErr)}`);
        }
      } else {
        setSnap(parsed);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : "Load failed";
      setError(message);
    } finally {
      setLoading(false);
    }
  }, [urlInput, fidInput]);

  const handlePostButton = useCallback(
    async (target: string, inputs: Record<string, unknown>) => {
      if (!currentSourceUrl) {
        setError("Missing current source URL");
        return;
      }

      // Compute snap: run VM locally
      if (isFiniteComputeSnap(snap)) {
        setLoading(true);
        setError(null);
        try {
          // Rejects bytecode whose header disagrees with the envelope (§3.4).
          const { module: mod } = loadComputeModule(snap!.compute!);
          const fid = parseUserFid(fidInput);
          const snapUrl = currentSourceUrl;
          if (!localStateRef.current[snapUrl]) localStateRef.current[snapUrl] = {};
          if (!sharedStateRef.current[snapUrl]) sharedStateRef.current[snapUrl] = {};
          const handler = createSyscallHandler(fid, localStateRef.current[snapUrl]!, sharedStateRef.current[snapUrl]!);
          const vm = new SnapVM(mod, { gasLimit: snap!.compute!.gas_limit ?? 500000, syscallHandler: handler });
          const inputsMap = jsonToSnapValue(inputs);
          const result = await vm.execute(snap!.compute!.entrypoint ?? "main", [snapString("post"), inputsMap, snapI64(0)]);
          if (result.success && result.renderedUi != null) {
            setSnap({ ...snap!, ui: result.renderedUi as SnapPageResponse["ui"] });
          } else if (result.error) {
            setError(`VM: ${result.error}`);
          }
        } catch (vmErr) {
          setError(`VM: ${vmErr instanceof Error ? vmErr.message : String(vmErr)}`);
        } finally {
          setLoading(false);
        }
        return;
      }

      if (!target) target = currentSourceUrl;

      const fid = parseUserFid(fidInput);
      const timestamp = Math.floor(Date.now() / 1000);
      const nextSourceUrl = coerceUpstreamUrlToMatchCurrentSnap(
        new URL(toAbsoluteSnapTarget(currentSourceUrl, target)),
        new URL(currentSourceUrl),
      ).toString();
      const payload: SnapPayload = {
        fid,
        inputs: inputs as SnapPayload["inputs"],
        timestamp,
        audience: new URL(nextSourceUrl).origin,
        user: { fid },
        surface: { type: "standalone" },
      };

      setLoading(true);
      setError(null);
      try {
        const jfsEnvelope = {
          header: "dev",
          payload: encodePayload(payload),
          signature: "dev",
        };

        const res = await fetch(nextSourceUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            Accept: SNAP_UPSTREAM_ACCEPT,
          },
          body: JSON.stringify(jfsEnvelope),
        });
        const text = await res.text();
        let json: unknown;
        try {
          json = JSON.parse(text) as unknown;
        } catch {
          throw new Error(
            res.ok
              ? "Snap response is not JSON"
              : `POST failed (${res.status})`,
          );
        }
        if (!res.ok) {
          throw new Error(formatUpstreamSnapFailure(json, res.status, "POST"));
        }

        const parsed = parseSnapPayload(json);
        setSnap(parsed);
        setCurrentSourceUrl(nextSourceUrl);
        setUrlInput(nextSourceUrl);
      } catch (e) {
        const message = e instanceof Error ? e.message : "POST failed";
        setError(message);
      } finally {
        setLoading(false);
      }
    },
    [currentSourceUrl, fidInput, snap],
  );

  const handleLinkButton = useCallback(async (target: string) => {
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      setError("Invalid link URL");
      return;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      setError("Only http: and https: links are supported");
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const res = await fetch(target, {
        headers: { Accept: SNAP_UPSTREAM_ACCEPT },
      });
      const text = await res.text();
      let json: unknown;
      try {
        json = JSON.parse(text) as unknown;
      } catch {
        await Linking.openURL(target);
        return;
      }
      if (!res.ok) {
        await Linking.openURL(target);
        return;
      }
      const parsedSnap = parseSnapPayload(json);
      setSnap(parsedSnap);
      setCurrentSourceUrl(target);
      setUrlInput(target);
    } catch {
      try {
        await Linking.openURL(target);
      } catch (e) {
        setError(e instanceof Error ? e.message : "Could not open link");
      }
    } finally {
      setLoading(false);
    }
  }, []);

  const previewIsStale = urlDiffersFromLoadedSnap(urlInput, currentSourceUrl);
  const urlValid = normalizeSnapUrl(urlInput) !== null;

  return (
    <KeyboardAvoidingView
      style={[styles.root, { backgroundColor: colors.bg }]}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <StatusBar style={mode === "dark" ? "light" : "dark"} />
      <View style={styles.layout}>
        <ScrollView
          style={styles.pageScroll}
          contentContainerStyle={styles.pageScrollContent}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator
        >
          <View style={styles.headerRow}>
            <Text style={[styles.title, { color: colors.text }]}>
              Snap emulator (native)
            </Text>
            <Pressable
              style={[
                styles.modeToggle,
                { backgroundColor: colors.surface, borderColor: colors.border },
              ]}
              onPress={toggleMode}
            >
              <Text style={[styles.modeToggleText, { color: colors.text }]}>
                {mode === "dark" ? "Light" : "Dark"}
              </Text>
            </Pressable>
          </View>

          <Text style={[styles.label, { color: colors.textSecondary }]}>
            Snap URL
          </Text>
          <View>
            <View style={{ flexDirection: "row", gap: 6 }}>
              <TextInput
                style={[
                  styles.urlInput,
                  {
                    flex: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.inputBg,
                    color: colors.text,
                  },
                ]}
                value={urlInput}
                onChangeText={(t) => {
                  setUrlInput(t);
                  setShowHistory(false);
                }}
                placeholder="http://localhost:3016 or https://..."
                placeholderTextColor={colors.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="default"
                maxLength={512}
                onFocus={() => {
                  if (urlHistory.length > 0) setShowHistory(true);
                }}
              />
              {urlHistory.length > 0 && (
                <Pressable
                  onPress={() => setShowHistory((v) => !v)}
                  style={[
                    styles.historyToggle,
                    {
                      borderColor: colors.border,
                      backgroundColor: colors.inputBg,
                    },
                  ]}
                >
                  <Text style={{ color: colors.text, fontSize: 13 }}>
                    {showHistory ? "▲" : "▼"}
                  </Text>
                </Pressable>
              )}
            </View>
            {showHistory && urlHistory.length > 0 && (
              <View
                style={[
                  styles.historyDropdown,
                  {
                    borderColor: colors.border,
                    backgroundColor: colors.surface,
                  },
                ]}
              >
                {urlHistory.map((url) => (
                  <Pressable
                    key={url}
                    style={({ pressed }) => [
                      styles.historyItem,
                      pressed && { backgroundColor: colors.inputBg },
                      url === urlInput && { backgroundColor: colors.inputBg },
                    ]}
                    onPress={() => {
                      setUrlInput(url);
                      setShowHistory(false);
                    }}
                  >
                    <Text
                      style={[styles.historyItemText, { color: colors.text }]}
                      numberOfLines={1}
                    >
                      {url}
                    </Text>
                  </Pressable>
                ))}
              </View>
            )}
          </View>

          <Text style={[styles.label, { color: colors.textSecondary }]}>
            User FID
          </Text>
          <TextInput
            style={[
              styles.input,
              {
                borderColor: colors.border,
                backgroundColor: colors.inputBg,
                color: colors.text,
              },
            ]}
            value={fidInput}
            onChangeText={setFidInput}
            placeholder="e.g. 12345"
            placeholderTextColor={colors.textSecondary}
            keyboardType="number-pad"
          />

          <Pressable
            style={({ pressed }) => [
              styles.loadBtn,
              pressed && styles.loadBtnPressed,
              (loading || !urlValid) && styles.loadBtnDisabled,
            ]}
            onPress={() => void handleLoad()}
            disabled={loading || !urlValid}
          >
            <Text style={styles.loadBtnText}>Load</Text>
          </Pressable>

          {previewIsStale ? (
            <Text style={styles.urlStaleHint}>
              URL changed — tap Load to fetch this snap (preview below is still
              the previous one).
            </Text>
          ) : null}

          {error && !snap ? <Text style={styles.error}>{error}</Text> : null}

          {snap ? (
            <>
              <View
                style={styles.previewWrap}
                onLayout={(e) =>
                  setSnapHeight(Math.round(e.nativeEvent.layout.height))
                }
              >
                {/* A live session renders its retained scene; `snap.ui` is the
                    static fallback for clients that cannot run it at all
                    (§8.5). */}
                <SnapCard
                  snap={
                    (continuous.sceneSpec?.root
                      ? { ...snap, ui: continuous.sceneSpec }
                      : snap) as SnapPage
                  }
                  loading={loading}
                  onInput={
                    continuousCompute
                      ? (signal) => {
                          if (signal.kind === "button") {
                            continuous.setButton(signal.name, signal.pressed);
                          } else {
                            continuous.moveAxis(signal.name, signal.value);
                          }
                        }
                      : undefined
                  }
                  appearance={mode}
                  colors={colors}
                  showOverflowWarning
                  handlers={
                    {
                      submit: (target, inputs) => {
                        void handlePostButton(target, inputs);
                      },
                      open_url: (target) => {
                        if (target) void handleLinkButton(target);
                      },
                      open_snap: (target) => {
                        Alert.alert(
                          "Client Action",
                          `open_snap\n${target || "(no url)"}`,
                        );
                      },
                      open_mini_app: (url) => {
                        Alert.alert(
                          "Client Action",
                          `open_mini_app\n${url || "(no url)"}`,
                        );
                      },
                      view_cast: ({ hash }) => {
                        Alert.alert(
                          "Client Action",
                          `view_cast\nhash: ${hash || "(none)"}`,
                        );
                      },
                      view_profile: ({ fid }) => {
                        Alert.alert(
                          "Client Action",
                          `view_profile\nfid: ${fid || "(none)"}`,
                        );
                      },
                      view_channel: ({ channelKey }) => {
                        Alert.alert(
                          "Client Action",
                          `view_channel\nchannelKey: ${channelKey || "(none)"}`,
                        );
                      },
                      compose_cast: ({ text }) => {
                        Alert.alert(
                          "Client Action",
                          `compose_cast\n${text || "(no text)"}`,
                        );
                      },
                      view_token: ({ token }) => {
                        Alert.alert(
                          "Client Action",
                          `view_token\n${token || "(no token)"}`,
                        );
                      },
                      send_token: ({ token }) => {
                        Alert.alert(
                          "Client Action",
                          `send_token\n${token || "(no token)"}`,
                        );
                      },
                      swap_token: ({ sellToken, buyToken }) => {
                        Alert.alert(
                          "Client Action",
                          `swap_token\nsell: ${sellToken || "(none)"} buy: ${buyToken || "(none)"}`,
                        );
                      },
                    } satisfies SnapActionHandlers
                  }
                />
                {snapHeight !== null && (
                  <View style={styles.heightOverlay}>
                    <Text style={styles.heightText}>
                      {snapHeight}px
                      {snapHeight > 500 ? " (over 500px limit)" : ""}
                    </Text>
                  </View>
                )}
              </View>
              {continuousCompute ? (
                <ContinuousSessionPanel
                  session={continuous}
                  inputs={continuousCompute.inputs ?? []}
                />
              ) : null}
              {error ? <Text style={styles.previewError}>{error}</Text> : null}
            </>
          ) : (
            <View style={styles.placeholderWrap}>
              <Text
                style={[styles.placeholder, { color: colors.textSecondary }]}
              >
                Enter a snap URL and tap Load. Supports full URLs, host:port, or
                just a port number.
              </Text>
            </View>
          )}
        </ScrollView>
      </View>
    </KeyboardAvoidingView>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <AppContent />
    </ThemeProvider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  layout: {
    flex: 1,
    maxWidth: 520,
    width: "100%",
    alignSelf: "center",
  },
  pageScroll: { flex: 1 },
  pageScrollContent: {
    paddingTop: 56,
    paddingHorizontal: 16,
    paddingBottom: 32,
    gap: 10,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  title: { fontSize: 22, fontWeight: "700" },
  modeToggle: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  modeToggleText: { fontSize: 13, fontWeight: "600" },
  hint: { fontSize: 13, marginBottom: 8 },
  hintMono: {
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
  },
  label: { fontSize: 12, fontWeight: "600" },
  urlInput: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
  },
  input: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
  },
  loadBtn: {
    backgroundColor: "#286983",
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: "center",
  },
  loadBtnPressed: { opacity: 0.9 },
  loadBtnDisabled: { opacity: 0.45 },
  loadBtnText: { color: "#fff", fontSize: 16, fontWeight: "600" },
  urlStaleHint: {
    fontSize: 13,
    color: "#b45309",
    marginTop: 8,
    lineHeight: 18,
  },
  error: { color: "#b91c1c", fontSize: 14, marginTop: 4 },
  previewError: {
    color: "#b91c1c",
    fontSize: 13,
    marginTop: 4,
  },
  placeholder: { fontSize: 14 },
  placeholderWrap: {
    paddingTop: 24,
    paddingBottom: 16,
  },
  previewWrap: {
    marginTop: 8,
    marginHorizontal: -16,
    paddingHorizontal: 16,
    paddingBottom: 4,
  },
  heightOverlay: {
    alignSelf: "flex-end",
    marginTop: 4,
    marginRight: 4,
    backgroundColor: "rgba(0,0,0,0.6)",
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  heightText: {
    color: "#fff",
    fontSize: 11,
    fontFamily: "Menlo",
  },
  historyToggle: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    width: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  historyDropdown: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    marginTop: 4,
    overflow: "hidden",
  },
  historyItem: {
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  historyItemText: {
    fontSize: 14,
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
  },
});
