import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Box, Text, useApp, useInput, useStdout } from "ink";

import type {
  AgentThreadSummary,
  PendingRequest,
} from "../protocol/types.js";
import type { AgentKind, RateLimitWindow, Tone } from "../state/model.js";
import type { SessionModel, WorkspaceFile } from "../state/session.js";
import type { CockpitSession, SessionManager, SessionSpec } from "../session/manager.js";
import {
  commitWorkspace,
  readWorkspaceDiff,
  stageAllWorkspaceFiles,
  stageWorkspaceFile,
  unstageAllWorkspaceFiles,
  unstageWorkspaceFile,
  type WorkspaceDiff,
} from "../workspace/git.js";
import {
  SLASH_COMMANDS,
  parseSlashCommand,
  slashCompletion,
  slashSuggestions,
  type SlashCommand,
} from "./commands.js";
import { parseMouseInput } from "./mouse.js";
import { terminalTitle, workspaceName } from "./presentation.js";
import {
  TranscriptRenderer,
  wrapText,
  type TranscriptLine,
  type TranscriptViewport,
} from "./transcript.js";

interface AppProps {
  manager: SessionManager;
}

interface Question {
  id: string;
  header: string;
  question: string;
  isSecret: boolean;
  options: Array<{ label: string; description: string }>;
}

interface QuestionDraft {
  request: PendingRequest;
  sessionId: string;
  threadId: string | null;
  index: number;
  answers: Record<string, { answers: string[] }>;
  input: string;
  cursor: number;
}

interface ThreadPickerState {
  owner: string;
  token: symbol;
  threads: AgentThreadSummary[];
  selected: number;
  loading: boolean;
  error: string | null;
}

interface LauncherState {
  agent: AgentKind;
  path: string;
  cursor: number;
  error: string | null;
}

interface DiffState {
  owner: string;
  token: symbol;
  file: WorkspaceFile;
  value: WorkspaceDiff | null;
  loading: boolean;
  error: string | null;
  offset: number;
}

type Focus = "composer" | "fold" | "git" | "chat" | "diff" | "side";
type ComposerMode = "chat" | "commit";
type SideView = "help" | "status" | "usage" | "effort" | "sessions" | "permission";

const BODY_FIRST_CONTENT_Y = 5;
const GIT_FIRST_FILE_Y = 6;

export const App = ({ manager }: AppProps) => {
  const { exit } = useApp();
  const { stdout } = useStdout();
  useSyncExternalStore(manager.subscribe, manager.snapshot, manager.snapshot);

  const [size, setSize] = useState(() => ({
    width: stdout.columns ?? 120,
    height: stdout.rows ?? 40,
  }));
  const [input, setInput] = useState("");
  const [cursor, setCursor] = useState(0);
  const [composerMode, setComposerMode] = useState<ComposerMode>("chat");
  const [focusedRequest, setFocusedRequest] = useState<PendingRequest | null>(null);
  const [questionDraft, setQuestionDraft] = useState<QuestionDraft | null>(null);
  const [pickerState, setThreadPicker] = useState<ThreadPickerState | null>(null);
  const [launcher, setLauncher] = useState<LauncherState | null>(null);
  const [focus, setFocus] = useState<Focus>("composer");
  const [gitOwner, setGitOwner] = useState<string | null>(null);
  const [gitSelectedState, setGitSelected] = useState(0);
  const [gitNoticeState, setGitNotice] = useState<string | null>(null);
  const [gitBusyState, setGitBusy] = useState(false);
  const [diffState, setDiff] = useState<DiffState | null>(null);
  const [sideView, setSideView] = useState<SideView | null>(null);
  const [sideSelected, setSideSelected] = useState(0);
  const [commandNotice, setCommandNotice] = useState<string | null>(null);

  const renderers = useRef(new Map<string, TranscriptRenderer>());
  const session = manager.active;
  const model = session?.model;

  const threadPicker = pickerState?.owner === session?.id ? pickerState : null;
  const pending = model?.pendingRequests[0] ?? null;
  const requestFocused = pending !== null && focusedRequest === pending;
  const workspaceEpoch = model?.workspaceEpoch;
  const workspaceKey = session ? `${session.id}:${workspaceEpoch}` : null;
  const gitSelected = gitOwner === workspaceKey ? gitSelectedState : 0;
  const gitNotice = gitOwner === workspaceKey ? gitNoticeState : null;
  const gitBusy = gitOwner === workspaceKey && gitBusyState;
  const diff = diffState?.owner === workspaceKey ? diffState : null;
  const currentWorkspace = () => manager.activeId === session?.id && model?.workspaceEpoch === workspaceEpoch;
  const questions = useMemo(() => questionsFrom(pending), [pending]);
  const matchingDraft = (draft: QuestionDraft | null): QuestionDraft | null =>
    draft && draft.request === pending && draft.sessionId === session?.id && draft.threadId === model?.threadId
      ? draft
      : null;
  const draft = matchingDraft(questionDraft);
  const questionIndex = draft?.index ?? 0;
  const question = questions[questionIndex] ?? null;
  const updateQuestionDraft = (update: (current: QuestionDraft) => QuestionDraft) => {
    if (!pending || !session || !model || manager.activeId !== session.id) return;
    const initial: QuestionDraft = {
      request: pending,
      sessionId: session.id,
      threadId: model.threadId,
      index: 0,
      answers: {},
      input: "",
      cursor: 0,
    };
    setQuestionDraft((current) => update(matchingDraft(current) ?? initial));
  };
  const wide = size.width >= 78;
  const displayHeight = Math.max(12, size.height);
  const bodyRows = Math.max(7, displayHeight - 6);
  const availableWidth = Math.max(40, size.width - (wide ? 1 : 0));
  const chatWidth = wide
    ? Math.max(28, Math.floor(availableWidth * (diff ? 1 / 3 : 2 / 3)))
    : size.width;
  const sideWidth = wide ? Math.max(28, availableWidth - chatWidth) : 0;
  const conversationRows = Math.max(4, bodyRows - 2);
  const commandMatches = useMemo(() => slashSuggestions(input), [input]);
  const slashActive = composerMode === "chat" && !requestFocused && input.startsWith("/");
  const visibleSideView = slashActive ? "autocomplete" : sideView;
  const diffRows = conversationRows;

  const renderer = useMemo(() => {
    if (!session) return new TranscriptRenderer();
    const existing = renderers.current.get(session.id);
    if (existing) return existing;
    const created = new TranscriptRenderer();
    renderers.current.set(session.id, created);
    return created;
  }, [session]);

  const transcriptWidth = Math.max(20, chatWidth - 4);
  const layout = model ? renderer.layout(model, transcriptWidth) : null;
  const transcript: TranscriptViewport = model
    ? renderer.viewport(model, transcriptWidth, conversationRows, model.scrollOffset)
    : emptyViewport();

  const selectedFile = model?.workspaceFiles[gitSelected];
  const gitCapacity = Math.max(1, bodyRows - 6);
  const gitListStart = clamp(
    gitSelected - gitCapacity + 1,
    0,
    Math.max(0, (model?.workspaceFiles.length ?? 0) - gitCapacity),
  );
  const diffLines = useMemo(
    () => buildDiffLines(diff?.value?.text ?? "", Math.max(12, sideWidth - 4)),
    [diff?.value?.text, sideWidth],
  );
  const visibleDiffLines = diffLines.slice(diff?.offset ?? 0, (diff?.offset ?? 0) + diffRows);

  useEffect(() => {
    const resize = () => setSize({ width: stdout.columns ?? 120, height: stdout.rows ?? 40 });
    stdout.on("resize", resize);
    return () => {
      stdout.off("resize", resize);
    };
  }, [stdout]);

  useEffect(() => {
    if (!model) return;
    stdout.write(`\u001B]0;${terminalTitle(model.cwd, model.turnStatus)}\u0007`);
  }, [model, model?.cwd, model?.turnStatus, stdout]);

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

  useLayoutEffect(() => {
    setQuestionDraft(null);
    setFocusedRequest(null);
  }, [session?.id, model?.threadId, pending]);

  const sessionId = session?.id;
  useLayoutEffect(() => {
    setInput("");
    setCursor(0);
    setComposerMode("chat");
    setThreadPicker(null);
    setDiff(null);
    setSideView(null);
    setSideSelected(0);
    setCommandNotice(null);
    setFocus("composer");
  }, [sessionId, model?.threadId]);

  // A cwd correction changes Git ownership, but doesn't discard a chat draft
  // in the same conversation. An open commit draft belongs to the old cwd.
  useLayoutEffect(() => {
    setGitOwner(workspaceKey);
    setGitSelected(0);
    setGitNotice(null);
    setGitBusy(false);
    setDiff(null);
    if (composerMode === "commit") {
      setComposerMode("chat");
      setInput("");
      setCursor(0);
    }
    setFocus((current) => current === "git" || current === "diff" ? "composer" : current);
  }, [workspaceKey]);

  useEffect(() => {
    if (!manager.sessions.length) exit();
  }, [exit, manager.sessions.length]);

  const refreshWorkspace = useCallback(async () => {
    if (!session) return;
    await manager.refreshWorkspace(session.id);
  }, [manager, session]);

  const reportError = (error: unknown) => {
    model?.apply({ type: "error", message: errorMessage(error) });
    manager.touch();
  };

  const scrollTranscript = (lines: number) => {
    if (!model) return;
    model.scrollOffset = Math.min(transcript.maxOffset, Math.max(0, model.scrollOffset + lines));
    manager.touch();
  };

  const scrollDiff = (lines: number) => {
    setDiff((current) =>
      current
        ? {
            ...current,
            offset: Math.max(
              0,
              Math.min(Math.max(0, diffLines.length - diffRows), current.offset + lines),
            ),
          }
        : current,
    );
  };

  const toggleNode = (nodeId: string) => {
    if (!model) return;
    model.toggleFold(nodeId);
    model.selectedNodeId = nodeId;
    manager.touch();
  };

  const cycleToggle = (direction: 1 | -1) => {
    if (!model || !layout || !layout.toggles.length) return;
    const keys = layout.toggles;
    const index = model.selectedNodeId ? keys.indexOf(model.selectedNodeId) : -1;
    const next = keys[(index + direction + keys.length) % keys.length] ?? null;
    model.selectedNodeId = next;
    setFocus("fold");
    if (next) {
      const line = renderer.lineOf(layout, next);
      if (line >= 0 && (line < transcript.start || line >= transcript.end)) {
        model.scrollOffset = Math.max(0, transcript.bottomStart - line);
      }
    }
    manager.touch();
  };

  const answerRequest = (request: PendingRequest, decision: unknown) => {
    if (!session || manager.activeId !== session.id) return;
    manager.resolveRequest(session.id, request, decision);
    setFocusedRequest(null);
  };

  const answerQuestion = (answer: string) => {
    if (!pending || pending.kind !== "userInput" || !question) return;
    const nextAnswers = { ...draft?.answers, [question.id]: { answers: [answer] } };
    if (questionIndex + 1 < questions.length) {
      updateQuestionDraft((current) => ({
        ...current,
        answers: nextAnswers,
        index: questionIndex + 1,
        input: "",
        cursor: 0,
      }));
      return;
    }
    answerRequest(pending, { answers: nextAnswers });
  };

  const submit = () => {
    const text = input.trim();
    if (!text || !model || !session) return;
    if (composerMode === "commit") {
      if (!currentWorkspace() || gitBusy) return;
      setGitBusy(true);
      void commitWorkspace(model.cwd, text)
        .then((output) => {
          if (!currentWorkspace()) return;
          setGitNotice(oneLine(output) || "Commit created");
          setComposerMode("chat");
          setInput("");
          setCursor(0);
          setFocus("git");
          return refreshWorkspace();
        })
        .catch((error: unknown) => { if (currentWorkspace()) setGitNotice(errorMessage(error)); })
        .finally(() => { if (currentWorkspace()) setGitBusy(false); });
      return;
    }
    if (text.startsWith("/")) {
      executeSlash(text);
      return;
    }
    if (!model.threadId) return;
    model.addLocalPrompt(text);
    model.scrollOffset = 0;
    manager.touch();
    setInput("");
    setCursor(0);
    setFocus("composer");
    void session.provider.send(text).catch(reportError);
  };

  const openThreadPicker = () => {
    if (!session) return;
    setSideView(null);
    setDiff(null);
    const token = Symbol();
    setThreadPicker({ owner: session.id, token, threads: [], selected: 0, loading: true, error: null });
    const finish = (threads: AgentThreadSummary[], error: string | null) =>
      setThreadPicker((current) => current?.token === token
        ? { ...current, threads, loading: false, error }
        : current);
    void session.provider
      .listThreads()
      .then((threads) => finish(threads, null))
      .catch((error: unknown) => finish([], errorMessage(error)));
  };

  const switchThread = (thread: AgentThreadSummary | undefined) => {
    if (!thread || !session || !model || !threadPicker || manager.activeId !== session.id) return;
    if (thread.id === model.threadId) {
      setThreadPicker(null);
      return;
    }
    if (model.activeTurnId) {
      setThreadPicker((current) =>
        current
          ? { ...current, error: "Interrupt the active turn before switching threads" }
          : current,
      );
      return;
    }
    setThreadPicker((current) => (current ? { ...current, loading: true, error: null } : current));
    void session.provider
      .resumeThread(thread.id)
      .then(() => {
        model.scrollOffset = 0;
        manager.touch();
        setThreadPicker((current) => current?.token === threadPicker.token ? null : current);
      })
      .catch((error: unknown) =>
        setThreadPicker((current) =>
          current?.token === threadPicker.token ? { ...current, loading: false, error: errorMessage(error) } : current,
        ),
      );
  };

  const openDiff = (file: WorkspaceFile | undefined) => {
    if (!file || !model || !workspaceKey || !currentWorkspace()) return;
    const token = Symbol();
    setDiff({ owner: workspaceKey, token, file, value: null, loading: true, error: null, offset: 0 });
    setFocus("diff");
    void readWorkspaceDiff(model.cwd, file)
      .then((value) =>
        setDiff((current) =>
          currentWorkspace() && current?.token === token ? { ...current, value, loading: false } : current,
        ),
      )
      .catch((error: unknown) =>
        setDiff((current) =>
          currentWorkspace() && current?.token === token
            ? { ...current, loading: false, error: errorMessage(error) }
            : current,
        ),
      );
  };

  const runGitAction = (action: () => Promise<unknown>, success: string) => {
    if (gitBusy || !currentWorkspace()) return;
    setGitBusy(true);
    setGitNotice(null);
    void action()
      .then(async () => {
        if (!currentWorkspace()) return;
        setGitNotice(success);
        await refreshWorkspace();
      })
      .catch((error: unknown) => { if (currentWorkspace()) setGitNotice(errorMessage(error)); })
      .finally(() => { if (currentWorkspace()) setGitBusy(false); });
  };

  const toggleSelectedStage = () => {
    if (!selectedFile || !model) return;
    const staged = (selectedFile.status[0] ?? " ") !== " " && selectedFile.status !== "??";
    runGitAction(
      () =>
        staged
          ? unstageWorkspaceFile(model.cwd, selectedFile.path)
          : stageWorkspaceFile(model.cwd, selectedFile.path),
      staged ? `Unstaged ${selectedFile.path}` : `Staged ${selectedFile.path}`,
    );
  };

  const showSideView = (view: SideView) => {
    setDiff(null);
    setSideView(view);
    setSideSelected(
      view === "effort" && model
        ? Math.max(
            0,
            model.reasoningEffortOptions.findIndex(
              (option) => option.value === model.reasoningEffort,
            ),
          )
        : view === "sessions"
          ? Math.max(0, manager.sessions.findIndex((entry) => entry.id === manager.activeId))
          : 0,
    );
    setFocus("side");
  };

  const setEffort = (effort: string | undefined) => {
    if (!effort || !session) return;
    try {
      session.provider.setReasoningEffort(effort);
      setCommandNotice(`Reasoning effort set to ${effort}`);
    } catch (error) {
      setCommandNotice(errorMessage(error));
    }
    showSideView("effort");
  };

  const setPermissionMode = (mode: string | undefined) => {
    if (!mode || !session) return;
    void session.provider
      .setPermissionMode(mode)
      .then(() => { if (currentWorkspace()) setCommandNotice(`Permission mode set to ${mode}`); })
      .catch((error: unknown) => { if (currentWorkspace()) setCommandNotice(errorMessage(error)); });
    showSideView("permission");
  };

  const openLauncher = () => {
    setSideView(null);
    setDiff(null);
    const path = model?.cwd ?? process.cwd();
    setLauncher({ agent: session?.spec.agent === "codex" ? "claude" : "codex", path, cursor: path.length, error: null });
  };

  const launchSession = (spec: SessionSpec) => {
    const created = manager.create(spec);
    manager.activate(created.id);
    setLauncher(null);
    setFocus("composer");
  };

  const closeSession = (id: string | undefined) => {
    if (!id) return;
    manager.close(id);
    if (!manager.sessions.length) {
      manager.closeAll();
      exit();
    }
  };

  const executeSlash = (value: string) => {
    const parsed = parseSlashCommand(value);
    setInput("");
    setCursor(0);
    if (!parsed) {
      setCommandNotice(`Unknown command: ${value.trim()}`);
      showSideView("help");
      return;
    }
    setCommandNotice(null);
    switch (parsed.name) {
      case "help":
        showSideView("help");
        return;
      case "new": {
        const [agentWord = "", ...rest] = parsed.argument.split(/\s+/u).filter(Boolean);
        const agent: AgentKind | null =
          agentWord === "claude" ? "claude" : agentWord === "codex" ? "codex" : null;
        if (!agent) {
          openLauncher();
          return;
        }
        launchSession({ agent, cwd: rest.join(" ") || model?.cwd || process.cwd() });
        return;
      }
      case "sessions":
        showSideView("sessions");
        return;
      case "close":
        closeSession(session?.id);
        return;
      case "status":
        showSideView("status");
        void session?.provider.refreshStatus().catch(reportError);
        return;
      case "usage":
        showSideView("usage");
        setCommandNotice("Refreshing account usage…");
        void session?.provider
          .refreshStatus()
          .then(() => setCommandNotice("Account usage refreshed"))
          .catch((error: unknown) => setCommandNotice(errorMessage(error)));
        return;
      case "reasoning":
        if (parsed.argument) setEffort(parsed.argument.toLowerCase());
        else showSideView("effort");
        return;
      case "permission":
        if (!session?.provider.capabilities.permissionModes.length) {
          setCommandNotice(`${session?.spec.agent ?? "This agent"} has no cockpit permission modes`);
          showSideView("help");
          return;
        }
        if (parsed.argument) setPermissionMode(parsed.argument);
        else showSideView("permission");
        return;
      case "threads":
        setSideView(null);
        openThreadPicker();
        return;
      case "git":
        if (!wide) {
          setCommandNotice("The split Git panel needs a terminal at least 78 columns wide");
          showSideView("help");
          return;
        }
        setSideView(null);
        setFocus("git");
        return;
      case "diff":
        if (!wide) {
          setCommandNotice("The split diff panel needs a terminal at least 78 columns wide");
          showSideView("help");
          return;
        }
        setSideView(null);
        openDiff(selectedFile);
        return;
      case "collapse":
      case "expand":
        model?.setFoldAll(parsed.name === "collapse");
        manager.touch();
        return;
      case "sync":
        showSideView("status");
        setCommandNotice("Refreshing thread and account state…");
        void Promise.all([session?.provider.syncThread(), session?.provider.refreshStatus()])
          .then(() => setCommandNotice("Thread and account state refreshed"))
          .catch((error: unknown) => setCommandNotice(errorMessage(error)));
        return;
      case "quit":
        manager.closeAll();
        exit();
    }
  };

  useInput((typed, key) => {
    const mouse = parseMouseInput(typed);
    if (mouse) {
      handleMouse(mouse);
      return;
    }

    if (launcher) {
      if (key.escape) setLauncher(null);
      else if (key.tab || key.leftArrow || key.rightArrow) {
        setLauncher((current) =>
          current ? { ...current, agent: current.agent === "codex" ? "claude" : "codex" } : current,
        );
      } else if (key.return) {
        launchSession({ agent: launcher.agent, cwd: launcher.path.trim() || process.cwd() });
      } else {
        editInput(typed, key, launcher.path, launcher.cursor, (value) =>
          setLauncher((current) =>
            current
              ? {
                  ...current,
                  path: typeof value === "function" ? value(current.path) : value,
                }
              : current,
          ),
        (value) =>
          setLauncher((current) =>
            current
              ? {
                  ...current,
                  cursor: typeof value === "function" ? value(current.cursor) : value,
                }
              : current,
          ));
      }
      return;
    }

    if (threadPicker) {
      if (key.escape || (key.ctrl && typed === "c")) setThreadPicker(null);
      else if (!threadPicker.loading && key.upArrow) {
        setThreadPicker((current) =>
          current
            ? { ...current, selected: clamp(current.selected - 1, 0, current.threads.length - 1) }
            : current,
        );
      } else if (!threadPicker.loading && key.downArrow) {
        setThreadPicker((current) =>
          current
            ? { ...current, selected: clamp(current.selected + 1, 0, current.threads.length - 1) }
            : current,
        );
      } else if (!threadPicker.loading && key.return) {
        switchThread(threadPicker.threads[threadPicker.selected]);
      } else if (!threadPicker.loading && /^[1-9]$/.test(typed)) {
        switchThread(threadPicker.threads[Number(typed) - 1]);
      }
      return;
    }

    if (key.ctrl && typed === "n") {
      setFocusedRequest(null);
      openLauncher();
      return;
    }
    if (key.ctrl && typed === "o") {
      manager.activateOffset(1);
      return;
    }
    if (key.meta && /^[1-9]$/.test(typed)) {
      const target = manager.sessions[Number(typed) - 1];
      if (target) manager.activate(target.id);
      return;
    }
    if (key.ctrl && typed === "t") {
      setFocusedRequest(null);
      openThreadPicker();
      return;
    }
    if (key.ctrl && typed === "g" && wide) {
      setFocusedRequest(null);
      setFocus("git");
      return;
    }
    if (key.ctrl && typed === "c") {
      if (model?.activeTurnId) void session?.provider.interrupt().catch(reportError);
      else {
        manager.closeAll();
        exit();
      }
      return;
    }

    if (key.ctrl && typed === "p") {
      if (pending) setFocusedRequest(requestFocused ? null : pending);
      return;
    }
    if (requestFocused && key.escape) {
      setFocusedRequest(null);
      return;
    }
    if (requestFocused && pending && pending.kind !== "userInput") {
      if (typed === "a") answerRequest(pending, "accept");
      else if (typed === "s") answerRequest(pending, "acceptForSession");
      else if (typed === "d") answerRequest(pending, "decline");
      else if (typed === "x") answerRequest(pending, "cancel");
      return;
    }
    if (requestFocused && pending?.kind === "userInput") {
      const option = /^[1-9]$/.test(typed) ? question?.options[Number(typed) - 1] : undefined;
      if (option) answerQuestion(option.label);
      else if (key.return) {
        const answer = draft?.input.trim();
        if (answer) answerQuestion(answer);
      } else {
        editInput(typed, key, draft?.input ?? "", draft?.cursor ?? 0,
          (value) => updateQuestionDraft((current) => ({
            ...current, input: typeof value === "function" ? value(current.input) : value,
          })),
          (value) => updateQuestionDraft((current) => ({
            ...current, cursor: typeof value === "function" ? value(current.cursor) : value,
          })),
        );
      }
      return;
    }

    if (composerMode === "commit") {
      if (key.escape) {
        setComposerMode("chat");
        setInput("");
        setCursor(0);
        setFocus("git");
      } else if (key.return) submit();
      else editInput(typed, key, input, cursor, setInput, setCursor);
      return;
    }

    if (slashActive) {
      if (key.escape) {
        setInput("");
        setCursor(0);
        setSideView(null);
        setFocus("composer");
      } else if (key.upArrow) {
        setSideSelected((selected) => clamp(selected - 1, 0, commandMatches.length - 1));
      } else if (key.downArrow) {
        setSideSelected((selected) => clamp(selected + 1, 0, commandMatches.length - 1));
      } else if (key.tab) {
        const command = commandMatches[sideSelected];
        if (command) {
          const completion = slashCompletion(command);
          setInput(completion);
          setCursor(completion.length);
        }
      } else if (key.return) {
        const fallback = commandMatches[sideSelected];
        executeSlash(parseSlashCommand(input) ? input : fallback ? slashCompletion(fallback) : input);
      } else {
        editInput(typed, key, input, cursor, setInput, setCursor);
      }
      return;
    }

    if (sideView && focus === "side") {
      const options =
        sideView === "effort"
          ? (model?.reasoningEffortOptions.length ?? 0)
          : sideView === "sessions"
            ? manager.sessions.length
            : sideView === "permission"
              ? (session?.provider.capabilities.permissionModes.length ?? 0)
              : 0;
      if (key.escape || key.leftArrow) {
        setSideView(null);
        setFocus("composer");
      } else if (typed === "/") {
        setSideView(null);
        setCommandNotice(null);
        setInput("/");
        setCursor(1);
        setSideSelected(0);
        setFocus("composer");
      } else if (key.upArrow) {
        setSideSelected((selected) => clamp(selected - 1, 0, options - 1));
      } else if (key.downArrow) {
        setSideSelected((selected) => clamp(selected + 1, 0, options - 1));
      } else if (key.return) {
        if (sideView === "effort") setEffort(model?.reasoningEffortOptions[sideSelected]?.value);
        else if (sideView === "permission") {
          setPermissionMode(session?.provider.capabilities.permissionModes[sideSelected]);
        } else if (sideView === "sessions") {
          const target = manager.sessions[sideSelected];
          if (target) {
            manager.activate(target.id);
            setSideView(null);
            setFocus("composer");
          }
        }
      } else if (sideView === "sessions" && typed === "x") {
        closeSession(manager.sessions[sideSelected]?.id);
      }
      return;
    }

    if (diff) {
      if (key.escape || typed === "q") {
        setDiff(null);
        setFocus("composer");
      } else if (key.leftArrow) setFocus("chat");
      else if (key.rightArrow) setFocus("diff");
      else if (key.upArrow) focus === "chat" ? scrollTranscript(1) : scrollDiff(-1);
      else if (key.downArrow) focus === "chat" ? scrollTranscript(-1) : scrollDiff(1);
      else if (key.pageUp) focus === "chat" ? scrollTranscript(conversationRows) : scrollDiff(-diffRows);
      else if (key.pageDown) {
        focus === "chat" ? scrollTranscript(-conversationRows) : scrollDiff(diffRows);
      }
      return;
    }

    if (focus === "git") {
      const files = model?.workspaceFiles ?? [];
      if (key.escape) setFocus("composer");
      else if (key.upArrow) setGitSelected((selected) => clamp(selected - 1, 0, files.length - 1));
      else if (key.downArrow) setGitSelected((selected) => clamp(selected + 1, 0, files.length - 1));
      else if (key.return) openDiff(selectedFile);
      else if (typed === "s") toggleSelectedStage();
      else if (typed === "a" && model) {
        runGitAction(() => stageAllWorkspaceFiles(model.cwd), "Staged all changes");
      } else if (typed === "u" && model) {
        runGitAction(() => unstageAllWorkspaceFiles(model.cwd), "Unstaged all changes");
      } else if (typed === "r") void refreshWorkspace();
      else if (typed === "c") {
        setComposerMode("commit");
        setInput("");
        setCursor(0);
      }
      return;
    }

    if (key.tab) {
      cycleToggle(key.shift ? -1 : 1);
      return;
    }
    if (focus === "fold" && typed === " " && model?.selectedNodeId) {
      toggleNode(model.selectedNodeId);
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
      scrollTranscript(transcript.maxOffset);
      return;
    }
    if (key.end) {
      scrollTranscript(-transcript.maxOffset);
      return;
    }
    if (key.escape) {
      if (focus === "fold" || focus === "chat") setFocus("composer");
      else if (model?.activeTurnId) void session?.provider.interrupt().catch(reportError);
      return;
    }
    if (key.return) {
      submit();
      return;
    }
    editInput(typed, key, input, cursor, setInput, setCursor);
  });

  const handleMouse = (mouse: NonNullable<ReturnType<typeof parseMouseInput>>) => {
    if (threadPicker && mouse.wheel && !threadPicker.loading) {
      const movement = mouse.wheel === "up" ? -1 : 1;
      setThreadPicker((current) =>
        current
          ? { ...current, selected: clamp(current.selected + movement, 0, current.threads.length - 1) }
          : current,
      );
      return;
    }
    if (mouse.action === "wheel") {
      const direction = mouse.wheel === "up" ? -3 : 3;
      if (wide && mouse.x > chatWidth + 1) {
        if (visibleSideView) return;
        if (diff) scrollDiff(direction);
        else {
          setGitSelected((selected) =>
            clamp(selected + Math.sign(direction), 0, (model?.workspaceFiles.length ?? 1) - 1),
          );
        }
      } else {
        scrollTranscript(-direction);
      }
      return;
    }
    if (mouse.action !== "press" || mouse.button !== 0) return;
    setFocusedRequest(null);
    if (mouse.y === 2 && manager.sessions.length) {
      const target = sessionAtColumn(manager.sessions, mouse.x);
      if (target) manager.activate(target);
      return;
    }
    if (wide && mouse.x > chatWidth + 1) {
      if (visibleSideView) {
        setFocus("side");
      } else if (diff) {
        if (mouse.y <= 4) {
          setDiff(null);
          setFocus("composer");
        } else setFocus("diff");
      } else {
        const fileIndex = gitListStart + mouse.y - GIT_FIRST_FILE_Y;
        const files = model?.workspaceFiles ?? [];
        if (fileIndex >= 0 && fileIndex < files.length) {
          setGitSelected(fileIndex);
          openDiff(files[fileIndex]);
        } else setFocus("git");
      }
      return;
    }
    const line = transcript.lines[mouse.y - BODY_FIRST_CONTENT_Y];
    if (line?.toggleKey) toggleNode(line.toggleKey);
    else setFocus("chat");
  };

  if (!model || !session) {
    return (
      <Box flexDirection="column" width={size.width}>
        <Text color="yellow">No sessions. Press Ctrl-C to exit.</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" width={size.width} height={displayHeight} overflow="hidden">
      <Header session={session} width={size.width} />
      <SessionBar manager={manager} width={size.width} />
      {launcher ? (
        <Launcher launcher={launcher} height={Math.max(8, displayHeight - 3)} />
      ) : threadPicker ? (
        <ThreadPicker
          picker={threadPicker}
          currentThreadId={model.threadId}
          height={Math.max(8, displayHeight - 3)}
          agent={session.spec.agent}
        />
      ) : (
        <Box
          flexGrow={1}
          flexBasis={0}
          minHeight={0}
          overflow="hidden"
          flexDirection="row"
          gap={wide ? 1 : 0}
        >
          <Box width={chatWidth} minHeight={0} overflow="hidden">
            {!wide && visibleSideView ? (
              <SidePanelView
                view={visibleSideView}
                session={session}
                manager={manager}
                commands={commandMatches}
                selected={sideSelected}
                notice={commandNotice}
              />
            ) : (
              <ConversationPanel
                transcript={transcript}
                selectedNodeId={model.selectedNodeId}
                focused={!requestFocused && (focus === "chat" || focus === "fold")}
              />
            )}
          </Box>
          {wide ? (
            <Box width={sideWidth} minHeight={0} overflow="hidden">
              {visibleSideView ? (
                <SidePanelView
                  view={visibleSideView}
                  session={session}
                  manager={manager}
                  commands={commandMatches}
                  selected={sideSelected}
                  notice={commandNotice}
                />
              ) : diff ? (
                <DiffPanel
                  diff={diff}
                  lines={visibleDiffLines}
                  start={diff.offset}
                  total={diffLines.length}
                  focused={focus === "diff" && !requestFocused}
                />
              ) : (
                <GitPanel
                  model={model}
                  selected={gitSelected}
                  height={bodyRows}
                  focused={focus === "git" && !requestFocused}
                  busy={gitBusy}
                  notice={gitNotice}
                />
              )}
            </Box>
          ) : null}
        </Box>
      )}
      {launcher || threadPicker ? null : (
        <PromptArea
          model={model}
          agent={session.spec.agent}
          pending={pending}
          requestFocused={requestFocused}
          question={question}
          questionIndex={questionIndex}
          questionCount={questions.length}
          input={requestFocused && pending?.kind === "userInput" ? draft?.input ?? "" : input}
          cursor={requestFocused && pending?.kind === "userInput" ? draft?.cursor ?? 0 : cursor}
          width={size.width}
          mode={composerMode}
          busy={gitBusy}
        />
      )}
      <Text dimColor wrap="truncate">
        {requestFocused ? "Request focused · Esc leave" : footerText(launcher, threadPicker, model, diff, focus, visibleSideView)}
      </Text>
    </Box>
  );
};

const Header = ({ session, width }: { session: CockpitSession; width: number }) => {
  const model = session.model;
  const usage = model.tokenUsage;
  const context =
    usage?.contextWindow && usage.contextWindow > 0
      ? `${Math.min(100, Math.round((usage.used / usage.contextWindow) * 100))}% ctx`
      : "ctx —";
  const running = model.turnStatus === "running";
  const status = running
    ? "● RUNNING"
    : model.turnStatus === "connecting"
      ? "◌ CONNECTING"
      : model.turnStatus === "failed"
        ? "✗ FAILED"
        : "○ IDLE";
  const value = [
    "COCKPIT",
    status,
    session.spec.agent === "claude" ? "Claude Code" : "Codex",
    workspaceName(model.cwd),
    model.model,
    model.reasoningEffort ? `effort ${model.reasoningEffort}` : "",
    model.permissionMode && model.permissionMode !== "default" ? `perm ${model.permissionMode}` : "",
    compactRateLimits(model),
    model.totalCostUsd === null ? "" : `$${model.totalCostUsd.toFixed(3)}`,
    model.workspaceBranch || "no branch",
    `${model.workspaceFiles.length} changed`,
    context,
  ]
    .filter(Boolean)
    .join("  │  ");
  return (
    <Box width={width}>
      <Text
        bold
        color={running ? "yellow" : model.turnStatus === "connecting" ? "cyan" : "green"}
        wrap="truncate"
      >
        {value}
      </Text>
    </Box>
  );
};

const SessionBar = ({ manager, width }: { manager: SessionManager; width: number }) => (
  <Box width={width}>
    <Text wrap="truncate">
      {manager.sessions.map((session, index) => {
        const active = session.id === manager.activeId;
        const running = session.model.turnStatus === "running";
        return (
          <Text
            key={session.id}
            bold={active}
            color={active ? "cyan" : running ? "yellow" : session.model.unread ? "magenta" : "gray"}
            {...(active ? { backgroundColor: "#14324a" } : {})}
          >
            {" "}
            {index + 1}·{session.spec.agent === "claude" ? "claude" : "codex"}·
            {workspaceName(session.model.cwd)} {running ? "●" : session.model.unread ? "✱" : "○"}{" "}
          </Text>
        );
      })}
      <Text dimColor> Ctrl-N new · Ctrl-O next · Alt-1…9 jump</Text>
    </Text>
  </Box>
);

const SidePanelView = ({
  view,
  session,
  manager,
  commands,
  selected,
  notice,
}: {
  view: SideView | "autocomplete";
  session: CockpitSession;
  manager: SessionManager;
  commands: SlashCommand[];
  selected: number;
  notice: string | null;
}) => {
  if (view === "autocomplete") {
    return <SlashAutocomplete commands={commands} selected={selected} notice={notice} />;
  }
  if (view === "help") return <SlashHelp notice={notice} />;
  if (view === "effort") return <EffortPanel model={session.model} selected={selected} notice={notice} />;
  if (view === "permission") {
    return <PermissionPanel session={session} selected={selected} notice={notice} />;
  }
  if (view === "sessions") return <SessionsPanel manager={manager} selected={selected} />;
  return <StatusPanel session={session} usageOnly={view === "usage"} notice={notice} />;
};

const SlashAutocomplete = ({
  commands,
  selected,
  notice,
}: {
  commands: SlashCommand[];
  selected: number;
  notice: string | null;
}) => (
  <Panel title="SLASH COMMANDS · autocomplete" borderColor="magenta">
    <Text dimColor>↑/↓ select · Tab complete · Enter run · Esc cancel</Text>
    {commands.length ? (
      commands.map((command, index) => (
        <Text
          key={command.name}
          bold={index === selected}
          color={index === selected ? "magenta" : "cyan"}
          {...(index === selected ? { backgroundColor: "#34203f" } : {})}
          wrap="truncate"
        >
          {index === selected ? "›" : " "} /{command.name}
          {command.argument ? ` ${command.argument}` : ""} · {command.description}
        </Text>
      ))
    ) : (
      <Text color="yellow">No matching cockpit command. Press Enter for help.</Text>
    )}
    {notice ? <Text color="yellow">{notice}</Text> : null}
  </Panel>
);

const SlashHelp = ({ notice }: { notice: string | null }) => (
  <Panel title="HELP · cockpit slash commands" borderColor="magenta">
    <Text dimColor>Native cockpit actions; they are never sent as prompt text.</Text>
    {SLASH_COMMANDS.map((command) => (
      <Text key={command.name} wrap="truncate">
        <Text bold color="cyan">
          /{command.name}
          {command.argument ? ` ${command.argument}` : ""}
        </Text>{" "}
        · {command.description}
      </Text>
    ))}
    {notice ? <Text color="yellow">{notice}</Text> : null}
  </Panel>
);

const StatusPanel = ({
  session,
  usageOnly,
  notice,
}: {
  session: CockpitSession;
  usageOnly: boolean;
  notice: string | null;
}) => {
  const model = session.model;
  const usage = model.tokenUsage;
  const contextRemaining = usage?.contextWindow ? Math.max(0, usage.contextWindow - usage.used) : null;
  return (
    <Panel
      title={usageOnly ? "USAGE · account" : `STATUS · ${session.spec.agent} session`}
      borderColor="cyan"
    >
      {!usageOnly ? (
        <>
          <StatusRow label="AGENT" value={session.spec.agent} />
          <StatusRow label="WORKSPACE" value={model.cwd} />
          <StatusRow label="MODEL" value={model.model} />
          <StatusRow label="EFFORT" value={model.reasoningEffort ?? "—"} />
          <StatusRow label="PERMISSION" value={model.permissionMode ?? "agent default"} />
          <StatusRow label="TURN" value={model.activeTurnId ? "● running" : "○ idle"} />
          <StatusRow label="THREAD" value={model.threadId ?? "connecting"} />
          <StatusRow label="TRANSPORT" value={model.transport ?? "connecting"} />
          <StatusRow
            label="SYNC"
            value={
              model.lastSyncedAt
                ? `updated ${relativeTime(Math.floor(model.lastSyncedAt / 1_000))}`
                : "event stream only"
            }
          />
          <StatusRow
            label="MEMORY"
            value={`${model.nodes.size} nodes · ${formatCount(model.retainedChars)} chars retained`}
          />
          <StatusRow
            label="CONTEXT"
            value={
              usage?.contextWindow
                ? `${formatCount(contextRemaining ?? 0)} left · ${formatCount(usage.used)}/${formatCount(usage.contextWindow)}`
                : "waiting for token usage"
            }
          />
          {model.totalCostUsd === null ? null : (
            <StatusRow label="COST" value={`$${model.totalCostUsd.toFixed(4)}`} />
          )}
        </>
      ) : null}
      <Text bold color="magenta">
        ACCOUNT USAGE
      </Text>
      {model.rateLimits?.primary || model.rateLimits?.secondary ? (
        <>
          <RateLimitRow label="PRIMARY" window={model.rateLimits?.primary ?? null} />
          <RateLimitRow label="SECONDARY" window={model.rateLimits?.secondary ?? null} />
        </>
      ) : model.rateLimits?.status ? (
        <Text color={model.rateLimits.status === "allowed" ? "green" : "yellow"}>
          <Text bold color="blue">
            {model.rateLimits.limitName ?? "limit"}
          </Text>{" "}
          · {model.rateLimits.status}
          {model.rateLimits.resetsAt ? ` · resets ${formatReset(model.rateLimits.resetsAt)}` : ""}
        </Text>
      ) : (
        <Text dimColor>No usage reported yet.</Text>
      )}
      {model.rateLimits?.planType ? <StatusRow label="PLAN" value={model.rateLimits.planType} /> : null}
      {notice ? <Text color="yellow">{notice}</Text> : null}
      {model.warnings.slice(-3).map((warning, index) => (
        <Text key={`${warning}-${index}`} color="yellow" wrap="truncate">
          ! {warning}
        </Text>
      ))}
    </Panel>
  );
};

const StatusRow = ({ label, value }: { label: string; value: string }) => (
  <Text wrap="truncate">
    <Text bold color="blue">
      {label}
    </Text>{" "}
    · {value}
  </Text>
);

const RateLimitRow = ({ label, window }: { label: string; window: RateLimitWindow | null }) => (
  <Text color={window && rateRemaining(window) <= 20 ? "yellow" : "green"} wrap="truncate">
    <Text bold color="blue">
      {label}
    </Text>{" "}
    ·{" "}
    {window
      ? `${rateWindowName(window)} · ${rateRemaining(window)}% remaining${
          window.resetsAt ? ` · resets ${formatReset(window.resetsAt)}` : ""
        }`
      : "unavailable"}
  </Text>
);

const EffortPanel = ({
  model,
  selected,
  notice,
}: {
  model: SessionModel;
  selected: number;
  notice: string | null;
}) => (
  <Panel title="REASONING EFFORT" borderColor="magenta">
    <Text>
      Current: <Text bold color="magenta">{model.reasoningEffort ?? "—"}</Text>
    </Text>
    <Text dimColor>↑/↓ select · Enter apply · Esc close</Text>
    {model.reasoningEffortOptions.length ? (
      model.reasoningEffortOptions.map((option, index) => {
        const active = option.value === model.reasoningEffort;
        const highlighted = index === selected;
        return (
          <Box key={option.value} flexDirection="column" minHeight={2}>
            <Text
              bold={highlighted}
              color={highlighted ? "magenta" : active ? "green" : "cyan"}
              {...(highlighted ? { backgroundColor: "#34203f" } : {})}
            >
              {highlighted ? "›" : " "} {option.value}
              {active ? " · current" : ""}
            </Text>
            <Text dimColor wrap="truncate">
              {"  "}
              {option.description || "Supported by the current model"}
            </Text>
          </Box>
        );
      })
    ) : (
      <Text color="yellow">Waiting for the model's supported effort levels…</Text>
    )}
    {notice ? <Text color="yellow">{notice}</Text> : null}
  </Panel>
);

const PermissionPanel = ({
  session,
  selected,
  notice,
}: {
  session: CockpitSession;
  selected: number;
  notice: string | null;
}) => (
  <Panel title="PERMISSION MODE" borderColor="magenta">
    <Text>
      Current: <Text bold color="magenta">{session.model.permissionMode ?? "—"}</Text>
    </Text>
    <Text dimColor>↑/↓ select · Enter apply · Esc close</Text>
    {session.provider.capabilities.permissionModes.map((mode, index) => (
      <Text
        key={mode}
        bold={index === selected}
        color={index === selected ? "magenta" : mode === session.model.permissionMode ? "green" : "cyan"}
        {...(index === selected ? { backgroundColor: "#34203f" } : {})}
      >
        {index === selected ? "›" : " "} {mode}
        {mode === session.model.permissionMode ? " · current" : ""}
      </Text>
    ))}
    {notice ? <Text color="yellow">{notice}</Text> : null}
  </Panel>
);

const SessionsPanel = ({ manager, selected }: { manager: SessionManager; selected: number }) => (
  <Panel title="SESSIONS" borderColor="cyan">
    <Text dimColor>↑/↓ select · Enter switch · x close · Ctrl-N new</Text>
    {manager.sessions.map((session, index) => {
      const highlighted = index === selected;
      const model = session.model;
      return (
        <Box key={session.id} flexDirection="column" minHeight={2}>
          <Text
            bold={highlighted}
            color={highlighted ? "cyan" : session.id === manager.activeId ? "green" : "white"}
            {...(highlighted ? { backgroundColor: "#173149" } : {})}
            wrap="truncate"
          >
            {highlighted ? "›" : " "} {index + 1} {session.spec.agent} · {workspaceName(model.cwd)}
            {session.id === manager.activeId ? " · active" : ""}
            {model.turnStatus === "running" ? " · ● running" : ""}
            {model.unread ? " · ✱" : ""}
          </Text>
          <Text dimColor wrap="truncate">
            {"  "}
            {model.model} · {model.nodes.size} nodes · {model.workspaceFiles.length} changed files
          </Text>
        </Box>
      );
    })}
  </Panel>
);

export const ConversationPanel = ({
  transcript,
  selectedNodeId,
  focused,
}: {
  transcript: TranscriptViewport;
  selectedNodeId: string | null;
  focused: boolean;
}) => {
  const position = transcript.total
    ? `${transcript.start + 1}–${transcript.end}/${transcript.total}`
    : "empty";
  const scroll = `${transcript.start > 0 ? "↑ older" : ""}${
    transcript.start > 0 && transcript.end < transcript.total ? " · " : ""
  }${transcript.end < transcript.total ? "↓ newer" : ""}`;
  return (
    <Panel
      title={`THREAD ${position}${scroll ? ` · ${scroll}` : ""}`}
      borderColor={focused ? "cyan" : "gray"}
    >
      {transcript.lines.length ? (
        transcript.lines.map((line) => (
          <TranscriptRow key={line.id} line={line} selected={line.toggleKey === selectedNodeId} />
        ))
      ) : (
        <Text dimColor>Type a request below to begin.</Text>
      )}
    </Panel>
  );
};

const TranscriptRow = ({ line, selected }: { line: TranscriptLine; selected: boolean }) => {
  const colors = toneColors(line.tone);
  if (line.kind !== "body") {
    return (
      <Text
        bold={line.kind === "header"}
        color={colors.accent}
        {...(selected ? { backgroundColor: "#2d344d" } : {})}
        wrap="truncate"
      >
        {line.text}
      </Text>
    );
  }
  return (
    <Box width="100%" minHeight={1} backgroundColor={colors.background} overflow="hidden">
      <Text color={colors.text} wrap="truncate">
        {line.text}
      </Text>
    </Box>
  );
};

const GitPanel = ({
  model,
  selected,
  height,
  focused,
  busy,
  notice,
}: {
  model: SessionModel;
  selected: number;
  height: number;
  focused: boolean;
  busy: boolean;
  notice: string | null;
}) => {
  const capacity = Math.max(1, height - 6);
  const start = clamp(selected - capacity + 1, 0, Math.max(0, model.workspaceFiles.length - capacity));
  const visible = model.workspaceFiles.slice(start, start + capacity);
  return (
    <Panel
      title={`GIT · ${model.workspaceBranch || "not a repository"}`}
      borderColor={focused ? "cyan" : "gray"}
    >
      <Text dimColor wrap="truncate">
        ↵ diff · s stage · a all · u clear · c commit
      </Text>
      {model.workspaceFiles.length ? (
        visible.map((file, index) => {
          const absoluteIndex = start + index;
          const active = absoluteIndex === selected;
          return (
            <Text
              key={`${file.status}-${file.path}`}
              bold={active}
              color={gitColor(file.status)}
              {...(active ? { backgroundColor: "#26354b" } : {})}
              wrap="truncate"
            >
              {active ? "›" : " "} {file.status} {file.path}
            </Text>
          );
        })
      ) : (
        <Text color="green">✓ Clean worktree</Text>
      )}
      {busy ? <Text color="cyan">● Git operation running</Text> : null}
      {notice ? (
        <Text color={notice.toLowerCase().includes("error") ? "red" : "yellow"} wrap="truncate">
          {notice}
        </Text>
      ) : null}
      {model.warnings.slice(-2).map((warning, index) => (
        <Text key={`${warning}-${index}`} color="yellow" wrap="truncate">
          ! {warning}
        </Text>
      ))}
    </Panel>
  );
};

const DiffPanel = ({
  diff,
  lines,
  start,
  total,
  focused,
}: {
  diff: DiffState;
  lines: string[];
  start: number;
  total: number;
  focused: boolean;
}) => (
  <Panel
    title={`[x] DIFF · ${diff.file.path}${
      diff.value ? ` · +${diff.value.additions} -${diff.value.deletions}` : ""
    } · ${total ? `${start + 1}–${Math.min(total, start + lines.length)}/${total}` : "empty"}`}
    borderColor={focused ? "cyan" : "gray"}
  >
    {diff.loading ? <Text color="cyan">Loading complete diff…</Text> : null}
    {diff.error ? <Text color="red">{diff.error}</Text> : null}
    {!diff.loading && !diff.error
      ? lines.map((line, index) => <DiffLine key={`${start + index}-${line}`} value={line} />)
      : null}
  </Panel>
);

const DiffLine = ({ value }: { value: string }) => {
  const color =
    value.startsWith("+") && !value.startsWith("+++")
      ? "green"
      : value.startsWith("-") && !value.startsWith("---")
        ? "red"
        : value.startsWith("@@")
          ? "magenta"
          : value.startsWith("diff ") || value.startsWith("+++") || value.startsWith("---")
            ? "cyan"
            : "white";
  return (
    <Text color={color} wrap="truncate">
      {value || " "}
    </Text>
  );
};

const Launcher = ({ launcher, height }: { launcher: LauncherState; height: number }) => (
  <Panel title="NEW SESSION" borderColor="magenta">
    <Text dimColor>Tab switches agent · type a workspace path · Enter starts · Esc cancels</Text>
    <Box minHeight={1} />
    <Text>
      <Text bold color="blue">
        AGENT
      </Text>{" "}
      ·{" "}
      <Text bold color={launcher.agent === "codex" ? "magenta" : "gray"}>
        {launcher.agent === "codex" ? "› codex" : "  codex"}
      </Text>
      {"   "}
      <Text bold color={launcher.agent === "claude" ? "magenta" : "gray"}>
        {launcher.agent === "claude" ? "› claude" : "  claude"}
      </Text>
    </Text>
    <Text>
      <Text bold color="blue">
        PATH
      </Text>{" "}
      · {renderInput(launcher.path, launcher.cursor, false)}
    </Text>
    {launcher.error ? <Text color="red">{launcher.error}</Text> : null}
    <Box minHeight={Math.max(0, height - 8)} />
  </Panel>
);

interface PromptAreaProps {
  model: SessionModel;
  agent: AgentKind;
  pending: PendingRequest | null;
  requestFocused: boolean;
  question: Question | null;
  questionIndex: number;
  questionCount: number;
  input: string;
  cursor: number;
  width: number;
  mode: ComposerMode;
  busy: boolean;
}

const PromptArea = ({
  model,
  agent,
  pending,
  requestFocused,
  question,
  questionIndex,
  questionCount,
  input,
  cursor,
  width,
  mode,
  busy,
}: PromptAreaProps) => {
  if (requestFocused && pending && pending.kind !== "userInput") {
    return (
      <Box borderStyle="round" borderColor="yellow" paddingX={1} flexDirection="column" width={width}>
        <Text bold color="yellow">
          {pending.title}
        </Text>
        <Text wrap="truncate">{pending.detail}</Text>
        <Text>
          <Text bold color="green">
            [a]
          </Text>{" "}
          allow once{" "}
          <Text bold color="green">
            [s]
          </Text>{" "}
          allow session{" "}
          <Text bold color="red">
            [d]
          </Text>{" "}
          decline <Text bold>[x]</Text> cancel · Esc leave
        </Text>
      </Box>
    );
  }
  if (requestFocused && pending?.kind === "userInput" && question) {
    return (
      <Box borderStyle="round" borderColor="yellow" paddingX={1} flexDirection="column" width={width}>
        <Text bold color="yellow">
          {question.header} ({questionIndex + 1}/{questionCount}) · Esc leave
        </Text>
        <Text>{question.question}</Text>
        {question.options.slice(0, 9).map((option, index) => (
          <Text key={option.label}>
            <Text bold color="cyan">
              [{index + 1}] {option.label}
            </Text>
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
  const committing = mode === "commit";
  const commanding = !committing && input.startsWith("/");
  return (
    <Box flexDirection="column">
      {pending ? <Text color="yellow" wrap="truncate">Ctrl-P review · Pending: {pending.title} · {pending.detail}</Text> : null}
      <Box
        borderStyle="round"
        borderColor={
          committing ? "yellow" : commanding ? "magenta" : model.activeTurnId ? "cyan" : "gray"
        }
        paddingX={1}
        width={width}
      >
        <Text
          bold
          color={committing ? "yellow" : commanding ? "magenta" : model.threadId ? "green" : "yellow"}
        >
          {committing ? "commit" : commanding ? "command" : model.activeTurnId ? "steer" : agent}
          {" › "}
        </Text>
        <Text>{renderInput(input, cursor, false)}</Text>
        {!model.threadId ? <Text dimColor> connecting…</Text> : null}
        {busy ? <Text dimColor> working…</Text> : null}
      </Box>
    </Box>
  );
};

const Panel = ({
  title,
  children,
  borderColor = "gray",
}: {
  title: string;
  children: ReactNode;
  borderColor?: string;
}) => (
  <Box
    borderStyle="round"
    borderColor={borderColor}
    paddingX={1}
    flexDirection="column"
    flexGrow={1}
    flexBasis={0}
    flexShrink={1}
    minHeight={0}
    overflow="hidden"
  >
    <Box flexShrink={0}>
      <Text bold color="blue" wrap="truncate">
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
  agent,
}: {
  picker: ThreadPickerState;
  currentThreadId: string | null;
  height: number;
  agent: AgentKind;
}) => {
  const capacity = Math.max(1, Math.floor((height - 4) / 2));
  const start = Math.min(
    Math.max(0, picker.selected - capacity + 1),
    Math.max(0, picker.threads.length - capacity),
  );
  const visible = picker.threads.slice(start, start + capacity);
  return (
    <Panel title={`THREADS · recent ${agent} sessions`}>
      {picker.loading ? <Text color="cyan">Loading…</Text> : null}
      {picker.error ? <Text color="red">{picker.error}</Text> : null}
      {!picker.loading && !picker.error && !visible.length ? (
        <Text dimColor>No threads found.</Text>
      ) : null}
      {visible.map((thread, visibleIndex) => {
        const absoluteIndex = start + visibleIndex;
        const selected = absoluteIndex === picker.selected;
        const current = thread.id === currentThreadId;
        return (
          <Box key={thread.id} flexDirection="column" minHeight={2} overflow="hidden">
            <Text
              bold={selected}
              color={selected ? "cyan" : current ? "green" : "white"}
              {...(selected ? { backgroundColor: "#173149" } : {})}
              wrap="truncate"
            >
              {selected ? "›" : " "} {absoluteIndex < 9 ? `${absoluteIndex + 1} ` : "  "}
              {thread.isPinned ? "◆ " : ""}
              {workspaceName(thread.cwd)} · {oneLine(thread.name || thread.preview || "Untitled")}
              {current ? " · current" : ""}
              {thread.status === "active" ? " · ● running" : ""}
            </Text>
            <Text dimColor wrap="truncate">
              {"  "}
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
      question: String(question.question ?? "The agent needs your input"),
      isSecret: question.isSecret === true,
      options: rawOptions.map((option) => {
        const value = record(option);
        return { label: String(value.label ?? "Option"), description: String(value.description ?? "") };
      }),
    };
  });
};

const editInput = (
  typed: string,
  key: {
    leftArrow: boolean;
    rightArrow: boolean;
    backspace: boolean;
    delete: boolean;
    ctrl: boolean;
    meta: boolean;
  },
  input: string,
  cursor: number,
  setInput: (value: string | ((prior: string) => string)) => void,
  setCursor: (value: number | ((prior: number) => number)) => void,
) => {
  if (key.leftArrow) setCursor((value) => Math.max(0, value - 1));
  else if (key.rightArrow) setCursor((value) => Math.min(input.length, value + 1));
  else if (key.backspace || key.delete) {
    if (cursor > 0) {
      setInput((value) => `${value.slice(0, cursor - 1)}${value.slice(cursor)}`);
      setCursor((value) => Math.max(0, value - 1));
    }
  } else if (typed && !key.ctrl && !key.meta) {
    const text = printable(typed);
    if (!text) return;
    setInput((value) => `${value.slice(0, cursor)}${text}${value.slice(cursor)}`);
    setCursor((value) => value + text.length);
  }
};

/**
 * A paste arrives as one chunk that may carry newlines and other control
 * bytes. The composer is a single line, so they fold into spaces rather than
 * being smuggled into the prompt as invisible characters.
 */
const printable = (value: string): string =>
  Array.from(value)
    .map((character) => {
      const code = character.codePointAt(0) ?? 0;
      if (code === 10 || code === 13 || code === 9) return " ";
      return code < 32 || code === 127 ? "" : character;
    })
    .join("")
    .replace(/ {2,}/gu, " ");

const renderInput = (value: string, cursor: number, secret: boolean): string => {
  const visible = secret ? "•".repeat(value.length) : value;
  return `${visible.slice(0, cursor)}█${visible.slice(cursor)}`;
};

const toneColors = (tone: Tone): { accent: string; background: string; text: string } => {
  if (tone === "user") return { accent: "#ffb454", background: "#35220f", text: "#fff0d2" };
  if (tone === "assistant") return { accent: "#59c2ff", background: "#10283a", text: "#e4f4ff" };
  if (tone === "plan") return { accent: "#c792ea", background: "#251b33", text: "#f1ddff" };
  if (tone === "reasoning") return { accent: "#ffd166", background: "#302710", text: "#fff2bf" };
  if (tone === "activity") return { accent: "#78dba9", background: "#132b22", text: "#ddffed" };
  if (tone === "error") return { accent: "#ff6b6b", background: "#331616", text: "#ffdcdc" };
  return { accent: "gray", background: "#1d1d29", text: "white" };
};

const emptyViewport = (): TranscriptViewport => ({
  lines: [],
  start: 0,
  end: 0,
  total: 0,
  offset: 0,
  maxOffset: 0,
  bottomStart: 0,
});

const buildDiffLines = (value: string, width: number): string[] =>
  value
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .split("\n")
    .flatMap((line) => wrapText(line, width));

const gitColor = (status: string): string =>
  status === "??" || status.includes("A") ? "green" : status.includes("D") ? "red" : "yellow";

/** Which session tab sits under a click at column `x` on the session bar. */
export const sessionAtColumn = (
  sessions: Array<{ id: string; spec: { agent: AgentKind }; model: { cwd: string } }>,
  x: number,
): string | null => {
  let column = 1;
  for (const session of sessions) {
    const width =
      3 + (session.spec.agent === "claude" ? 6 : 5) + 1 + workspaceName(session.model.cwd).length + 3;
    if (x >= column && x < column + width) return session.id;
    column += width;
  }
  return null;
};

const footerText = (
  launcher: LauncherState | null,
  picker: ThreadPickerState | null,
  model: SessionModel,
  diff: DiffState | null,
  focus: Focus,
  sideView: SideView | "autocomplete" | null,
): string => {
  if (launcher) return "Tab agent · Enter start · Esc cancel";
  if (picker) return "↑/↓ select · Enter resume · 1–9 quick select · Esc close";
  if (sideView === "autocomplete") return "↑/↓ command · Tab autocomplete · Enter run · Esc cancel";
  if (sideView === "sessions") return "↑/↓ session · Enter switch · x close · Esc close";
  if (sideView) return "↑/↓ select · Enter apply · / opens commands · Esc close";
  if (diff) return `← chat / → diff · ↑/↓ scroll ${focus} · PgUp/PgDn page · Esc/q close diff`;
  if (focus === "git") {
    return "↑/↓ select · Enter diff · s stage · a all · u unstage · c commit · Esc chat";
  }
  return `${model.activeTurnId ? "Esc/Ctrl-C interrupt" : "Ctrl-C exit"} · Enter ${
    model.activeTurnId ? "steer" : "send"
  } · / commands · Tab folds · Space toggle · Ctrl-G git · Ctrl-T threads`;
};

const compactRateLimits = (model: SessionModel): string => {
  const windows = [model.rateLimits?.primary, model.rateLimits?.secondary].filter(
    (window): window is RateLimitWindow => Boolean(window),
  );
  if (windows.length) {
    return windows.map((window) => `${rateWindowName(window)} ${rateRemaining(window)}% left`).join(" · ");
  }
  return model.rateLimits?.status ? `limit ${model.rateLimits.status}` : "";
};

const rateRemaining = (window: RateLimitWindow): number =>
  Math.max(0, Math.min(100, Math.round(100 - window.usedPercent)));

const rateWindowName = (window: RateLimitWindow): string => {
  const minutes = window.windowDurationMins;
  if (!minutes) return "window";
  if (minutes % 1_440 === 0) return `${minutes / 1_440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
};

const formatReset = (timestampSeconds: number): string =>
  new Date(timestampSeconds * 1_000).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

const formatCount = (value: number): string => new Intl.NumberFormat().format(value);

const clamp = (value: number, minimum: number, maximum: number): number =>
  Math.max(minimum, Math.min(Math.max(minimum, maximum), value));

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
const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
