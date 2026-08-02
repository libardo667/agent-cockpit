import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Box, Text, useApp, useInput, useStdout } from "ink";

import type {
  AgentProvider,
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
  const stateRef = useRef(state);
  stateRef.current = state;

  const pending = state.pendingRequests[0] ?? null;
  const questions = useMemo(() => questionsFrom(pending), [pending]);
  const question = questions[questionIndex] ?? null;

  useEffect(() => {
    const resize = () => setSize({ width: stdout.columns ?? 120, height: stdout.rows ?? 40 });
    stdout.on("resize", resize);
    return () => {
      stdout.off("resize", resize);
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
      const snapshot = await readWorkspaceSnapshot(stateRef.current.cwd);
      if (active) {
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

  useInput((typed, key) => {
    if (key.ctrl && typed === "c") {
      if (state.activeTurnId) {
        void provider.interrupt().catch(reportError);
      } else {
        provider.close();
        exit();
      }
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

  const wide = size.width >= 108;
  const displayHeight = Math.max(20, size.height);
  return (
    <Box flexDirection="column" width={size.width} height={displayHeight}>
      <Header state={state} width={size.width} />
      <Box flexGrow={1} flexDirection="row" gap={1}>
        {wide ? (
          <Box width={28} flexDirection="column">
            <PlanPanel state={state} />
            <ReasoningPanel state={state} />
          </Box>
        ) : null}
        <Box flexGrow={1} flexDirection="column">
          <ConversationPanel state={state} width={wide ? size.width - 64 : size.width - 2} />
          <ActivityPanel state={state} width={wide ? size.width - 64 : size.width - 2} />
        </Box>
        {wide ? (
          <Box width={33} flexDirection="column">
            <WorkspacePanel state={state} />
            <EvidencePanel state={state} />
          </Box>
        ) : null}
      </Box>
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
      <Text dimColor>
        {state.activeTurnId ? "Esc/Ctrl-C interrupt" : "Ctrl-C exit"} · Enter {state.activeTurnId ? "steer" : "send"}
      </Text>
    </Box>
  );
};

const Header = ({ state, width }: { state: CockpitState; width: number }) => {
  const usage = state.tokenUsage;
  const context =
    usage?.contextWindow && usage.contextWindow > 0
      ? `${Math.round((usage.used / usage.contextWindow) * 100)}% ctx`
      : "ctx —";
  const line = [
    "AGENT COCKPIT",
    "Codex",
    state.model,
    state.workspaceBranch || leaf(state.cwd),
    `${state.workspaceFiles.length} changed`,
    context,
    state.transport === "shared" ? "shared daemon" : state.transport === "private" ? "private" : "connecting",
    state.turnStatus,
  ].join("  │  ");
  return (
    <Box width={width}>
      <Text bold color="cyan" wrap="truncate-end">
        {line}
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

const ConversationPanel = ({ state, width }: { state: CockpitState; width: number }) => (
  <Panel title="CONVERSATION" flexGrow={3}>
    {state.messages.length ? (
      state.messages.slice(-6).map((entry) => (
        <Text key={entry.id} wrap="wrap">
          <Text bold color={entry.role === "user" ? "green" : "cyan"}>
            {entry.role === "user" ? "you" : "agent"} ›{" "}
          </Text>
          {clipLines(entry.text, Math.max(30, width - 5), 3)}
        </Text>
      ))
    ) : (
      <Text dimColor>Type a request below to begin.</Text>
    )}
  </Panel>
);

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
        {state.workspaceFiles.length ? "~" : "✓"} {state.workspaceFiles.length} worktree changes observed
      </Text>
      <Text color={passed ? "green" : "gray"}>✓ {passed} successful commands observed</Text>
      <Text color={failed ? "red" : "gray"}>! {failed} command failures observed</Text>
      <Text color={state.pendingRequests.length ? "yellow" : "gray"}>
        ? {state.pendingRequests.length} pending decisions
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
    overflow="hidden"
  >
    <Text bold color="blue">
      {title}
    </Text>
    {children}
  </Box>
);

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
const clipLines = (value: string, width: number, lines: number) => clip(value.replaceAll("\n", " ↵ "), width * lines);
const formatDuration = (milliseconds: number) => (milliseconds < 1_000 ? `${milliseconds}ms` : `${(milliseconds / 1_000).toFixed(1)}s`);
const leaf = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;
const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
