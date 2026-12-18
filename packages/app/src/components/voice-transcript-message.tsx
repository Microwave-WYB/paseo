import Mic from "lucide-react-native/icons/mic";
import { memo, useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import { isWeb } from "@/constants/platform";
import type { Theme } from "@/styles/theme";

const ThemedMic = withUnistyles(Mic);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const EXPANDED = { expanded: true };
const COLLAPSED = { expanded: false };
/** The collapsed request line shows this much before the user expands it. */
const REQUEST_PREVIEW_CHARS = 40;

interface VoiceTranscriptMessageProps {
  speaker: "user" | "assistant";
  message: string;
  /** What this spoken turn asked the agent to do, when it asked anything. */
  request?: string;
}

/** A spoken turn from a voice call: the user's words as a bubble, the reply as quiet text. */
export const VoiceTranscriptMessage = memo(function VoiceTranscriptMessage({
  speaker,
  message,
  request,
}: VoiceTranscriptMessageProps) {
  if (speaker === "assistant") {
    return (
      <View style={styles.replyContainer}>
        <Text style={styles.replyText} selectable>
          {message}
        </Text>
      </View>
    );
  }
  return (
    <View style={styles.userContainer}>
      <View style={styles.bubble}>
        <View style={styles.bubbleRow}>
          <SpokenMarker />
          <Text style={styles.userText} selectable>
            {message}
          </Text>
        </View>
      </View>
      {request ? <VoiceRequestLine request={request} /> : null}
    </View>
  );
});

function SpokenMarker() {
  const { t } = useTranslation();
  return (
    <View
      style={styles.marker}
      accessible
      accessibilityLabel={t("realtimeVoice.transcript.spoken")}
    >
      <ThemedMic size={14} uniProps={mutedColorMapping} />
    </View>
  );
}

function VoiceRequestLine({ request }: { request: string }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((value) => !value), []);
  const collapsible = request.length > REQUEST_PREVIEW_CHARS;
  const text =
    expanded || !collapsible ? request : `${request.slice(0, REQUEST_PREVIEW_CHARS - 1)}…`;
  return (
    <PressHighlight
      onPress={collapsible ? toggle : undefined}
      disabled={!collapsible}
      accessibilityRole={collapsible ? "button" : "text"}
      accessibilityState={expanded ? EXPANDED : COLLAPSED}
      style={styles.requestLine}
      highlightStyle={styles.requestLinePressed}
    >
      <Text style={styles.requestText} selectable={expanded}>
        {t("realtimeVoice.transcript.asked", { text })}
      </Text>
    </PressHighlight>
  );
}

const styles = StyleSheet.create((theme) => ({
  userContainer: {
    alignItems: "flex-end",
    marginTop: theme.spacing[4],
    marginBottom: theme.spacing[1],
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  bubble: {
    backgroundColor: theme.colors.surface3,
    borderRadius: theme.borderRadius["2xl"],
    borderTopRightRadius: theme.borderRadius.sm,
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
    maxWidth: "100%",
    flexShrink: 1,
  },
  bubbleRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[2],
  },
  marker: {
    height: Math.round(theme.fontSize.content * 1.4),
    justifyContent: "center",
  },
  userText: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.content,
    lineHeight: Math.round(theme.fontSize.content * 1.4),
  },
  requestLine: {
    marginTop: theme.spacing[1],
    maxWidth: "100%",
    paddingHorizontal: theme.spacing[1],
    borderRadius: theme.borderRadius.sm,
  },
  requestLinePressed: {
    backgroundColor: theme.colors.surface2,
  },
  requestText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    textAlign: "right",
  },
  replyContainer: {
    paddingVertical: theme.spacing[2],
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  replyText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.content,
    lineHeight: Math.round(theme.fontSize.content * 1.4),
  },
}));
