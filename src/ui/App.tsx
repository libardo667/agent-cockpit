import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Box, Text, useApp, useInput, useStdout } from "ink";

import type {
  AgentProvider,
  AgentThreadSummary,
  PendingRequest,
  ProviderEvent,
  RequestId,
} from "../protocol/types.js";
import {
  addUserMessage,
  applyWorkspaceSnapshot,
  createInitialState,
  reduceEvent,
  resolvePendingRequest,
  type Activity,
  type CockpitState,
} from "../state/reducer.js";
import { readWorkspaceSnapshot } from "../workspace/git.js";
import { terminalTitle, workspaceName } from "./presentation.js";
import { parseMouseInput } from "./mouse.js";
import {
  buildTranscriptLines,
  transcriptViewport,
  type TranscriptLine,
  type TranscriptViewport,
} from "./transcript.js";

interface AppProps {
  provider: AgentProvider;
  cwd: string;
}

interface Question {
  id: string;
  header: string;
  question: string;
  isSecret: boolean;
  options: Array<{ label: string; description: string }>;
}

interface ThreadPickerState {
  threads: AgentThreadSummary[];
  selected: number;
  loading: boolean;
  error: string | null;
}

export const App = ({ provider, cwd }: AppProps) => {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [size, setSize] = useState(() => ({
    width: stdout.columns ?? 120,
    height: stdout.rows ?? 40,
  }));
  const [state, setState] = useState(() => createInitialState(cwd));
  const [input, setInput] = useState("");
  const [cursor, setCursor] = useState(0);
  const [questionIndex, setQuestionIndex] = useState(0);
  const [questionAnswers, setQuestionAnswers] = useState<Record<string, { answers: string[] }>>(
    {},
  );
  const [transcriptOffset, setTranscriptOffset] = useState(0);
  const [threadPicker, setThreadPicker] = useState<ThreadPickerState | null>(null);
  const stateRef = useRef(state);
  const priorTranscriptBottomStart = useRef(0);
  stateRef.current = state;

  const pending = state.pendingRequests[0] ?? null;
  const questions = useMemo(() => questionsFrom(pending), [pending]);
  const question = questions[questionIndex] ?? null;
  const wide = size.width >= 108;
  const displayHeight = Math.max(12, size.height);
  const centerWidth = Math.max(20, wide ? size.width - 64 : size.width - 2);
  const conversationRows = Math.max(4, Math.floor((displayHeight - 5) * 0.58) - 3);
  const transcriptLines = useMemo(
    () => buildTranscriptLines(state.messages, Math.max(16, centerWidth - 4)),
    [centerWidth, state.messages],
  );
  const transcript = transcriptViewport(transcriptLines, conversationRows, transcriptOffset);

  useEffect(() => {
    const resize = () => setSize({ width: stdout.columns ?? 120, height: stdout.rows ?? 40 });
    stdout.on("resize", resize);
    return () => {
      stdout.off("resize", resize);
    };
  }, [stdout]);

  useEffect(() => {
    stdout.write(`\u001B]0;${terminalTitle(state.cwd, state.turnStatus)}\u0007`);
  }, [state.cwd, state.turnStatus, stdout]);

  useEffect(
    () => () => {
      stdout.write("\u001B]0;Agent Cockpit\u0007");
    },
    [stdout],
  );

  useEffect(() => {
    stdout.write("\u001B[?1000h\u001B[?1006h");
    return () => {
      stdout.write("\u001B[?1006l\u001B[?1000l");
    };
  }, [stdout]);

  useEffect(() => {
    const onEvent = (event: ProviderEvent) => setState((current) => reduceEvent(current, event));
    provider.on("event", onEvent);
    void provider.start().catch((error: unknown) => {
      setState((current) =>
        reduceEvent(current, { type: "error", message: errorMessage(error) }),
      );
    });
    return () => {
      provider.off("event", onEvent);
      provider.close();
    };
  }, [provider]);

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      const snapshotCwd = stateRef.current.cwd;
      const snapshot = await readWorkspaceSnapshot(snapshotCwd);
      if (active && stateRef.current.cwd === snapshotCwd) {
        setState((current) => applyWorkspaceSnapshot(current, snapshot.branch, snapshot.files));
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 2_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [cwd]);

  useEffect(() => {
    setQuestionIndex(0);
    setQuestionAnswers({});
    setInput("");
    setCursor(0);
  }, [pending?.id]);

  useEffect(() => {
    setTranscriptOffset(0);
    setInput("");
    setCursor(0);
  }, [state.threadId]);

  useEffect(() => {
    const growth = transcript.bottomStart - priorTranscriptBottomStart.current;
    if (growth > 0 && transcriptOffset > 0) {
      setTranscriptOffset((offset) => offset + growth);
    }
    priorTranscriptBottomStart.current = transcript.bottomStart;
  }, [transcript.bottomStart, transcriptOffset]);

  const reportError = (error: unknown) =>
    setState((current) => reduceEvent(current, { type: "error", message: errorMessage(error) }));

  const answerRequest = (id: RequestId, decision: unknown) => {
    provider.resolveRequest(id, decision);
    setState((current) => resolvePendingRequest(current, id));
    setInput("");
    setCursor(0);
  };

  const answerQuestion = (answer: string) => {
    if (!pending || pending.kind !== "userInput" || !question) return;
    const nextAnswers = {
      ...questionAnswers,
      [question.id]: { answers: [answer] },
    };
    if (questionIndex + 1 < questions.length) {
      setQuestionAnswers(nextAnswers);
      setQuestionIndex((value) => value + 1);
      setInput("");
      setCursor(0);
      return;
    }
    answerRequest(pending.id, { answers: nextAnswers });
  };

  const submit = () => {
    const text = input.trim();
    if (!text) return;
    if (pending?.kind === "userInput") {
      answerQuestion(text);
      return;
    }
    if (!state.threadId) return;
    setState((current) => addUserMessage(current, text));
    setInput("");
    setCursor(0);
    void provider.send(text).catch(reportError);
  };

  const openThreadPicker = () => {
    setThreadPicker({ threads: [], selected: 0, loading: true, error: null });
    void provider
      .listThreads()
      .then((threads) => setThreadPicker({ threads, selected: 0, loading: false, error: null }))
      .catch((error: unknown) =>
        setThreadPicker({ threads: [], selected: 0, loading: false, error: errorMessage(error) }),
      );
  };

  const switchThread = (thread: AgentThreadSummary | undefined) => {
    if (!thread) return;
    if (thread.id === state.threadId) {
      setThreadPicker(null);
      return;
    }
    if (state.activeTurnId) {
      setThreadPicker((current) =>
        current
          ? { ...current, error: "Interrupt the active turn before switching threads" }
          : current,
      );
      return;
    }
    setThreadPicker((current) => (current ? { ...current, loading: true, error: null } : current));
    void provider
      .resumeThread(thread.id)
      .then(() => {
        setTranscriptOffset(0);
        setThreadPicker(null);
      })
      .catch((error: unknown) =>
        setThreadPicker((current) =>
          current ? { ...current, loading: false, error: errorMessage(error) } : current,
        ),
      );
  };

  const scrollTranscript = (lines: number) => {
    setTranscriptOffset((offset) => Math.min(transcript.maxOffset, Math.max(0, offset + lines)));
  };

  useInput((typed, key) => {
    const mouse = parseMouseInput(typed);
    if (mouse) {
      if (threadPicker && mouse.wheel && !threadPicker.loading) {
        const movement = mouse.wheel === "up" ? -1 : 1;
        setThreadPicker((current) =>
          current
            ? {
                ...current,
                selected: Math.max(
                  0,
                  Math.min(current.threads.length - 1, current.selected + movement),
                ),
              }
            : current,
        );
      } else if (mouse.wheel === "up") {
        scrollTranscript(3);
      } else if (mouse.wheel === "down") {
        scrollTranscript(-3);
      }
      return;
    }
    if (threadPicker) {
      if (key.escape || (key.ctrl && typed === "c")) {
        setThreadPicker(null);
      } else if (!threadPicker.loading && key.upArrow) {
        setThreadPicker((current) =>
          current ? { ...current, selected: Math.max(0, current.selected - 1) } : current,
        );
      } else if (!threadPicker.loading && key.downArrow) {
        setThreadPicker((current) =>
          current
            ? {
                ...current,
                selected: Math.max(0, Math.min(current.threads.length - 1, current.selected + 1)),
              }
            : current,
        );
      } else if (!threadPicker.loading && key.return) {
        switchThread(threadPicker.threads[threadPicker.selected]);
      } else if (!threadPicker.loading && /^[1-9]$/.test(typed)) {
        switchThread(threadPicker.threads[Number(typed) - 1]);
      }
      return;
    }
    if (key.ctrl && typed === "t") {
      openThreadPicker();
      return;
    }
    if (key.ctrl && typed === "c") {
      if (state.activeTurnId) {
        void provider.interrupt().catch(reportError);
      } else {
        provider.close();
        exit();
      }
      return;
    }

    if (key.pageUp) {
      scrollTranscript(Math.max(1, conversationRows - 2));
      return;
    }
    if (key.pageDown) {
      scrollTranscript(-Math.max(1, conversationRows - 2));
      return;
    }
    if (key.upArrow) {
      scrollTranscript(1);
      return;
    }
    if (key.downArrow) {
      scrollTranscript(-1);
      return;
    }
    if (key.home) {
      setTranscriptOffset(transcript.maxOffset);
      return;
    }
    if (key.end) {
      setTranscriptOffset(0);
      return;
    }
    if (key.escape) {
      if (state.activeTurnId) void provider.interrupt().catch(reportError);
      return;
    }

    if (pending && pending.kind !== "userInput") {
      if (typed === "a") answerRequest(pending.id, "accept");
      else if (typed === "s") answerRequest(pending.id, "acceptForSession");
      else if (typed === "d") answerRequest(pending.id, "decline");
      else if (typed === "x") answerRequest(pending.id, "cancel");
      return;
    }

    if (pending?.kind === "userInput" && /^[1-9]$/.test(typed)) {
      const option = question?.options[Number(typed) - 1];
      if (option) answerQuestion(option.label);
      return;
    }

    if (key.return) {
      submit();
      return;
    }
    if (key.leftArrow) {
      setCursor((value) => Math.max(0, value - 1));
      return;
    }
    if (key.rightArrow) {
      setCursor((value) => Math.min(input.length, value + 1));
      return;
    }
    if (key.backspace || key.delete) {
      if (cursor > 0) {
        setInput((value) => `${value.slice(0, cursor - 1)}${value.slice(cursor)}`);
        setCursor((value) => Math.max(0, value - 1));
      }
      return;
    }
    if (typed && !key.ctrl && !key.meta) {
      setInput((value) => `${value.slice(0, cursor)}${typed}${value.slice(cursor)}`);
      setCursor((value) => value + typed.length);
    }
  });

  return (
    <Box flexDirection="column" width={size.width} height={displayHeight} overflow="hidden">
      <Header state={state} width={size.width} />
      {threadPicker ? (
        <ThreadPicker
          picker={threadPicker}
          currentThreadId={state.threadId}
          height={Math.max(8, displayHeight - 2)}
        />
      ) : (
        <Box flexGrow={1} flexBasis={0} minHeight={0} overflow="hidden" flexDirection="row" gap={1}>
          {wide ? (
            <Box width={28} minHeight={0} overflow="hidden" flexDirection="column">
              <PlanPanel state={state} />
              <ReasoningPanel state={state} />
            </Box>
          ) : null}
          <Box flexGrow={1} flexBasis={0} minHeight={0} overflow="hidden" flexDirection="column">
            <ConversationPanel transcript={transcript} />
            <ActivityPanel state={state} width={centerWidth} />
          </Box>
          {wide ? (
            <Box width={33} minHeight={0} overflow="hidden" flexDirection="column">
              <WorkspacePanel state={state} />
              <EvidencePanel state={state} />
            </Box>
          ) : null}
        </Box>
      )}
      {threadPicker ? null : (
        <PromptArea
          state={state}
          pending={pending}
          question={question}
          questionIndex={questionIndex}
          questionCount={questions.length}
          input={input}
          cursor={cursor}
          width={size.width}
        />
      )}
      <Text dimColor>
        {threadPicker
          ? "↑/↓ select · Enter resume · 1–9 quick select · Esc close"
          : `${state.activeTurnId ? "Esc/Ctrl-C interrupt" : "Ctrl-C exit"} · Enter ${state.activeTurnId ? "steer" : "send"} · ↑/↓ or wheel scroll · PgUp/PgDn page · Ctrl-T threads`}
      </Text>
    </Box>
  );
};

const Header = ({ state, width }: { state: CockpitState; width: number }) => {
  const usage = state.tokenUsage;
  const context =
    usage?.contextWindow && usage.contextWindow > 0
      ? `${Math.min(100, Math.round((usage.used / usage.contextWindow) * 100))}% ctx`
      : "ctx —";
  const running = state.turnStatus === "inProgress";
  const status = running ? "● RUNNING" : state.turnStatus === "connecting" ? "◌ CONNECTING" : "○ IDLE";
  const line = [
    "AGENT COCKPIT",
    "Codex",
    state.model,
    state.workspaceBranch || workspaceName(state.cwd),
    `${state.workspaceFiles.length} changed`,
    context,
    state.transport === "shared" ? "shared daemon" : state.transport === "private" ? "private" : "connecting",
  ].join("  │  ");
  return (
    <Box width={width}>
      <Text bold color="cyan" wrap="truncate-end">
        {line}  │  <Text color={running ? "yellow" : state.turnStatus === "connecting" ? "cyan" : "green"}>{status}</Text>
      </Text>
    </Box>
  );
};

const PlanPanel = ({ state }: { state: CockpitState }) => (
  <Panel title={`PLAN ${state.plan.filter((step) => step.status === "completed").length}/${state.plan.length}`} flexGrow={2}>
    {state.plan.length ? (
      state.plan.slice(0, 10).map((step, index) => (
        <Text key={`${step.step}-${index}`} color={planColor(step.status)} wrap="truncate-end">
          {planGlyph(step.status)} {step.step}
        </Text>
      ))
    ) : (
      <Text dimColor>No shared plan yet</Text>
    )}
  </Panel>
);

const ReasoningPanel = ({ state }: { state: CockpitState }) => (
  <Panel title="REASONING SUMMARY" flexGrow={1}>
    <Text dimColor={!state.reasoning} wrap="wrap">
      {clip(state.reasoning || "Waiting for a model-provided summary", 180)}
    </Text>
  </Panel>
);

export const ConversationPanel = ({ transcript }: { transcript: TranscriptViewport }) => {
  const position = transcript.total
    ? `${transcript.start + 1}–${transcript.end}/${transcript.total}`
    : "empty";
  const scroll = `${transcript.start > 0 ? "↑ older" : ""}${transcript.start > 0 && transcript.end < transcript.total ? " · " : ""}${transcript.end < transcript.total ? "↓ newer" : ""}`;
  return (
    <Panel title={`CONVERSATION ${position}${scroll ? ` · ${scroll}` : ""}`} flexGrow={3}>
      {transcript.lines.length ? (
        transcript.lines.map((line) => <TranscriptRow key={line.id} line={line} />)
      ) : (
        <Text dimColor>Type a request below to begin.</Text>
      )}
    </Panel>
  );
};

const TranscriptRow = ({ line }: { line: TranscriptLine }) => {
  const user = line.role === "user";
  const color = user ? "#ffb454" : "#59c2ff";
  if (line.kind !== "content") {
    return (
      <Text bold color={color} wrap="truncate-end">
        {line.text}
      </Text>
    );
  }
  return (
    <Box
      width="100%"
      minHeight={1}
      backgroundColor={user ? "#35220f" : "#10283a"}
      overflow="hidden"
    >
      <Text color={color}>│ </Text>
      <Text color={user ? "#fff0d2" : "#e4f4ff"} wrap="truncate-end">{line.text}</Text>
    </Box>
  );
};

const ActivityPanel = ({ state, width }: { state: CockpitState; width: number }) => (
  <Panel title="ACTIVITY" flexGrow={2}>
    {state.activities.length ? (
      state.activities.slice(-7).map((activity) => (
        <ActivityLine key={activity.id} activity={activity} width={width} />
      ))
    ) : (
      <Text dimColor>No tool activity yet</Text>
    )}
  </Panel>
);

const ActivityLine = ({ activity, width }: { activity: Activity; width: number }) => {
  const outputLine = activity.output.trim().split("\n").at(-1) ?? "";
  const detail = outputLine || activity.detail;
  const duration = activity.durationMs === null ? "" : ` ${formatDuration(activity.durationMs)}`;
  return (
    <Text color={activityColor(activity)} wrap="truncate-end">
      {activityGlyph(activity)} {clip(activity.label, Math.max(18, Math.floor(width * 0.55)))}
      {duration}
      {detail ? <Text dimColor> — {clip(detail, Math.max(12, Math.floor(width * 0.35)))}</Text> : null}
    </Text>
  );
};

const WorkspacePanel = ({ state }: { state: CockpitState }) => (
  <Panel title={`WORKSPACE ${state.diff.additions ? `+${state.diff.additions}` : ""}${state.diff.deletions ? ` -${state.diff.deletions}` : ""}`} flexGrow={2}>
    <Text bold>{state.workspaceBranch || "not a Git repository"}</Text>
    {state.workspaceFiles.length ? (
      state.workspaceFiles.slice(0, 10).map((file) => (
        <Text key={`${file.status}-${file.path}`} wrap="truncate-end">
          <Text color={gitColor(file.status)}>{file.status.padEnd(2)}</Text> {file.path}
        </Text>
      ))
    ) : (
      <Text dimColor>Clean worktree</Text>
    )}
  </Panel>
);

const EvidencePanel = ({ state }: { state: CockpitState }) => {
  const commands = state.activities.filter((activity) => activity.kind === "command");
  const passed = commands.filter(
    (activity) => activity.status === "completed" && activity.exitCode === 0,
  ).length;
  const failed = commands.filter(
    (activity) => activity.status === "failed" || (activity.exitCode !== null && activity.exitCode !== 0),
  ).length;
  return (
    <Panel title="EVIDENCE" flexGrow={1}>
      <Text color={state.workspaceFiles.length ? "yellow" : "green"}>
        {state.workspaceFiles.length ? "~" : "✓"} worktree {state.workspaceFiles.length ? `${state.workspaceFiles.length} changed` : "clean"}
      </Text>
      <Text color={passed ? "green" : "gray"}>✓ commands {passed} passed</Text>
      <Text color={failed ? "red" : "gray"}>! commands {failed} failed</Text>
      <Text color={state.pendingRequests.length ? "yellow" : "gray"}>
        ? decisions {state.pendingRequests.length} pending
      </Text>
      {state.warnings.slice(-2).map((warning, index) => (
        <Text key={`${warning}-${index}`} color="yellow" wrap="truncate-end">
          ! {warning}
        </Text>
      ))}
    </Panel>
  );
};

interface PromptAreaProps {
  state: CockpitState;
  pending: PendingRequest | null;
  question: Question | null;
  questionIndex: number;
  questionCount: number;
  input: string;
  cursor: number;
  width: number;
}

const PromptArea = ({
  state,
  pending,
  question,
  questionIndex,
  questionCount,
  input,
  cursor,
  width,
}: PromptAreaProps) => {
  if (pending && pending.kind !== "userInput") {
    return (
      <Box borderStyle="round" borderColor="yellow" paddingX={1} flexDirection="column" width={width}>
        <Text bold color="yellow">
          {pending.title}
        </Text>
        <Text wrap="truncate-end">{pending.detail}</Text>
        <Text>
          <Text bold color="green">[a]</Text> allow once  <Text bold color="green">[s]</Text> allow session  <Text bold color="red">[d]</Text> decline  <Text bold>[x]</Text> cancel
        </Text>
      </Box>
    );
  }
  if (pending?.kind === "userInput" && question) {
    return (
      <Box borderStyle="round" borderColor="yellow" paddingX={1} flexDirection="column" width={width}>
        <Text bold color="yellow">
          {question.header} ({questionIndex + 1}/{questionCount})
        </Text>
        <Text>{question.question}</Text>
        {question.options.slice(0, 9).map((option, index) => (
          <Text key={option.label}>
            <Text bold color="cyan">[{index + 1}] {option.label}</Text>
            <Text dimColor> — {option.description}</Text>
          </Text>
        ))}
        <Text>
          <Text bold>&gt; </Text>
          {renderInput(input, cursor, question.isSecret)}
        </Text>
      </Box>
    );
  }
  return (
    <Box borderStyle="round" borderColor={state.activeTurnId ? "cyan" : "gray"} paddingX={1} width={width}>
      <Text bold color={state.threadId ? "green" : "yellow"}>
        {state.activeTurnId ? "steer" : "prompt"} ›{" "}
      </Text>
      <Text>{renderInput(input, cursor, false)}</Text>
      {!state.threadId ? <Text dimColor> connecting…</Text> : null}
    </Box>
  );
};

const Panel = ({
  title,
  children,
  flexGrow,
}: {
  title: string;
  children: ReactNode;
  flexGrow?: number;
}) => (
  <Box
    borderStyle="round"
    borderColor="gray"
    paddingX={1}
    flexDirection="column"
    flexGrow={flexGrow}
    flexBasis={0}
    flexShrink={1}
    minHeight={0}
    overflow="hidden"
  >
    <Box flexShrink={0}>
      <Text bold color="blue">
        {title}
      </Text>
    </Box>
    {children}
  </Box>
);

const ThreadPicker = ({
  picker,
  currentThreadId,
  height,
}: {
  picker: ThreadPickerState;
  currentThreadId: string | null;
  height: number;
}) => {
  const capacity = Math.max(1, Math.floor((height - 4) / 2));
  const start = Math.min(
    Math.max(0, picker.selected - capacity + 1),
    Math.max(0, picker.threads.length - capacity),
  );
  const visible = picker.threads.slice(start, start + capacity);
  return (
    <Panel title="THREADS · recent across workspaces" flexGrow={1}>
      {picker.loading ? <Text color="cyan">Loading native Codex threads…</Text> : null}
      {picker.error ? <Text color="red">{picker.error}</Text> : null}
      {!picker.loading && !picker.error && !visible.length ? <Text dimColor>No threads found.</Text> : null}
      {visible.map((thread, visibleIndex) => {
        const absoluteIndex = start + visibleIndex;
        const selected = absoluteIndex === picker.selected;
        const current = thread.id === currentThreadId;
        const running = thread.status === "active";
        return (
          <Box key={thread.id} flexDirection="column" minHeight={2} overflow="hidden">
            <Text
              bold={selected}
              color={selected ? "cyan" : current ? "green" : "white"}
              {...(selected ? { backgroundColor: "#173149" } : {})}
              wrap="truncate-end"
            >
              {selected ? "›" : " "} {absoluteIndex < 9 ? `${absoluteIndex + 1} ` : "  "}
              {thread.isPinned ? "◆ " : ""}{workspaceName(thread.cwd)} · {oneLine(thread.name || thread.preview || "Untitled thread")}
              {current ? " · current" : ""}{running ? " · ● running" : ""}
            </Text>
            <Text dimColor wrap="truncate-end">
                {oneLine(thread.preview || thread.id)} · {relativeTime(thread.updatedAt)}
            </Text>
          </Box>
        );
      })}
    </Panel>
  );
};

const questionsFrom = (request: PendingRequest | null): Question[] => {
  if (request?.kind !== "userInput") return [];
  const raw = Array.isArray(request.raw.questions) ? request.raw.questions : [];
  return raw.map((entry, index) => {
    const question = record(entry);
    const rawOptions = Array.isArray(question.options) ? question.options : [];
    return {
      id: String(question.id ?? `question-${index}`),
      header: String(question.header ?? "Question"),
      question: String(question.question ?? "Codex needs your input"),
      isSecret: question.isSecret === true,
      options: rawOptions.map((option) => {
        const value = record(option);
        return {
          label: String(value.label ?? "Option"),
          description: String(value.description ?? ""),
        };
      }),
    };
  });
};

const renderInput = (value: string, cursor: number, secret: boolean): string => {
  const visible = secret ? "•".repeat(value.length) : value;
  return `${visible.slice(0, cursor)}█${visible.slice(cursor)}`;
};

const planGlyph = (status: string) => (status === "completed" ? "✓" : status === "inProgress" ? "●" : "○");
const planColor = (status: string) => (status === "completed" ? "green" : status === "inProgress" ? "cyan" : "gray");
const activityGlyph = (activity: Activity) => {
  if (activity.status === "failed" || (activity.exitCode !== null && activity.exitCode !== 0)) return "✗";
  if (activity.status === "completed") return "✓";
  if (activity.status === "declined") return "⊘";
  return "●";
};
const activityColor = (activity: Activity) => {
  if (activity.status === "failed" || (activity.exitCode !== null && activity.exitCode !== 0)) return "red";
  if (activity.status === "completed") return "green";
  if (activity.status === "declined") return "gray";
  return "cyan";
};
const gitColor = (status: string) => (status === "?" || status === "A" ? "green" : status === "D" ? "red" : "yellow");
const clip = (value: string, length: number) => (value.length > length ? `${value.slice(0, Math.max(0, length - 1))}…` : value);
const formatDuration = (milliseconds: number) => (milliseconds < 1_000 ? `${milliseconds}ms` : `${(milliseconds / 1_000).toFixed(1)}s`);
const relativeTime = (timestampSeconds: number): string => {
  const elapsed = Math.max(0, Math.floor(Date.now() / 1_000) - timestampSeconds);
  if (elapsed < 60) return "now";
  if (elapsed < 3_600) return `${Math.floor(elapsed / 60)}m ago`;
  if (elapsed < 86_400) return `${Math.floor(elapsed / 3_600)}h ago`;
  return `${Math.floor(elapsed / 86_400)}d ago`;
};
const oneLine = (value: string): string => value.replaceAll(/\s+/gu, " ").trim();
const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
