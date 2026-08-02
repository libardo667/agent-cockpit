import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Box, Text, useApp, useInput, useStdout } from "ink";

import type {
  AgentProvider,
  AgentThreadSummary,
  PendingRequest,
  ProviderEvent,
  RateLimitWindow,
  RequestId,
} from "../protocol/types.js";
import {
  addUserMessage,
  applyWorkspaceSnapshot,
  createInitialState,
  reduceEvent,
  resolvePendingRequest,
  type CockpitState,
  type WorkspaceFile,
} from "../state/reducer.js";
import {
  commitWorkspace,
  readWorkspaceDiff,
  readWorkspaceSnapshot,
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
  buildTranscriptLines,
  transcriptToggleKeys,
  transcriptViewport,
  wrapText,
  type TranscriptLine,
  type TranscriptTone,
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

interface DiffState {
  file: WorkspaceFile;
  value: WorkspaceDiff | null;
  loading: boolean;
  error: string | null;
  offset: number;
}

type Focus = "composer" | "fold" | "git" | "chat" | "diff" | "side";
type ComposerMode = "chat" | "commit";
type SideView = "help" | "status" | "usage" | "effort";

const BODY_FIRST_CONTENT_Y = 4;
const GIT_FIRST_FILE_Y = 5;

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
  const [composerMode, setComposerMode] = useState<ComposerMode>("chat");
  const [questionIndex, setQuestionIndex] = useState(0);
  const [questionAnswers, setQuestionAnswers] = useState<Record<string, { answers: string[] }>>({});
  const [transcriptOffset, setTranscriptOffset] = useState(0);
  const [foldToggles, setFoldToggles] = useState<Set<string>>(() => new Set());
  const [selectedToggle, setSelectedToggle] = useState<string | null>(null);
  const [threadPicker, setThreadPicker] = useState<ThreadPickerState | null>(null);
  const [focus, setFocus] = useState<Focus>("composer");
  const [gitSelected, setGitSelected] = useState(0);
  const [gitNotice, setGitNotice] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [gitBusy, setGitBusy] = useState(false);
  const [diff, setDiff] = useState<DiffState | null>(null);
  const [sideView, setSideView] = useState<SideView | null>(null);
  const [sideSelected, setSideSelected] = useState(0);
  const [commandNotice, setCommandNotice] = useState<string | null>(null);
  const stateRef = useRef(state);
  const priorTranscriptBottomStart = useRef(0);
  stateRef.current = state;

  const pending = state.pendingRequests[0] ?? null;
  const questions = useMemo(() => questionsFrom(pending), [pending]);
  const question = questions[questionIndex] ?? null;
  const wide = size.width >= 78;
  const displayHeight = Math.max(12, size.height);
  const bodyRows = Math.max(7, displayHeight - 5);
  const availableWidth = Math.max(40, size.width - (wide ? 1 : 0));
  const chatWidth = wide
    ? Math.max(28, Math.floor(availableWidth * (diff ? 1 / 3 : 2 / 3)))
    : size.width;
  const sideWidth = wide ? Math.max(28, availableWidth - chatWidth) : 0;
  const conversationRows = Math.max(4, bodyRows - 3);
  const transcriptLines = useMemo(
    () => buildTranscriptLines(state, Math.max(20, chatWidth - 4), foldToggles),
    [chatWidth, foldToggles, state],
  );
  const transcript = transcriptViewport(transcriptLines, conversationRows, transcriptOffset);
  const toggleKeys = useMemo(() => transcriptToggleKeys(transcriptLines), [transcriptLines]);
  const selectedFile = state.workspaceFiles[gitSelected];
  const gitCapacity = Math.max(1, bodyRows - 6);
  const gitListStart = clamp(
    gitSelected - gitCapacity + 1,
    0,
    Math.max(0, state.workspaceFiles.length - gitCapacity),
  );
  const diffRows = conversationRows;
  const commandMatches = useMemo(() => slashSuggestions(input), [input]);
  const slashActive = composerMode === "chat" && !pending && input.startsWith("/");
  const visibleSideView = slashActive ? "autocomplete" : sideView;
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
      setState((current) => reduceEvent(current, { type: "error", message: errorMessage(error) }));
    });
    return () => {
      provider.off("event", onEvent);
      provider.close();
    };
  }, [provider]);

  const refreshWorkspace = useCallback(async () => {
    const snapshotCwd = stateRef.current.cwd;
    const snapshot = await readWorkspaceSnapshot(snapshotCwd);
    if (stateRef.current.cwd === snapshotCwd) {
      setState((current) => applyWorkspaceSnapshot(current, snapshot.branch, snapshot.files));
    }
  }, []);

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      if (!active) return;
      await refreshWorkspace();
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 2_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [refreshWorkspace]);

  useEffect(() => {
    if (!state.threadId) return;
    let active = true;
    const sync = async () => {
      try {
        await provider.syncThread();
        if (active) setSyncError(null);
      } catch (error) {
        if (active) setSyncError(errorMessage(error));
      }
    };
    void sync();
    const timer = setInterval(() => void sync(), 1_500);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [provider, state.threadId]);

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
    setComposerMode("chat");
    setFoldToggles(new Set());
    setSelectedToggle(null);
    setDiff(null);
    setSideView(null);
    setSideSelected(0);
    setCommandNotice(null);
    setFocus("composer");
    setSyncError(null);
  }, [state.threadId]);

  useEffect(() => {
    const growth = transcript.bottomStart - priorTranscriptBottomStart.current;
    if (growth > 0 && transcriptOffset > 0) {
      setTranscriptOffset((offset) => offset + growth);
    }
    priorTranscriptBottomStart.current = transcript.bottomStart;
  }, [transcript.bottomStart, transcriptOffset]);

  useEffect(() => {
    setGitSelected((selected) => Math.max(0, Math.min(state.workspaceFiles.length - 1, selected)));
  }, [state.workspaceFiles.length]);

  useEffect(() => {
    const count = slashActive ? commandMatches.length : sideView === "effort" ? state.reasoningEffortOptions.length : 0;
    setSideSelected((selected) => clamp(selected, 0, Math.max(0, count - 1)));
  }, [commandMatches.length, sideView, slashActive, state.reasoningEffortOptions.length]);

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
    const nextAnswers = { ...questionAnswers, [question.id]: { answers: [answer] } };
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
    if (composerMode === "commit") {
      setGitBusy(true);
      void commitWorkspace(state.cwd, text)
        .then((output) => {
          setGitNotice(oneLine(output) || "Commit created");
          setComposerMode("chat");
          setInput("");
          setCursor(0);
          setFocus("git");
          return refreshWorkspace();
        })
        .catch((error: unknown) => setGitNotice(errorMessage(error)))
        .finally(() => setGitBusy(false));
      return;
    }
    if (text.startsWith("/")) {
      executeSlash(text);
      return;
    }
    if (pending?.kind === "userInput") {
      answerQuestion(text);
      return;
    }
    if (!state.threadId) return;
    setState((current) => addUserMessage(current, text));
    setInput("");
    setCursor(0);
    setFocus("composer");
    void provider.send(text).catch(reportError);
  };

  const openThreadPicker = () => {
    setSideView(null);
    setDiff(null);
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
        current ? { ...current, error: "Interrupt the active turn before switching threads" } : current,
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

  const scrollDiff = (lines: number) => {
    setDiff((current) =>
      current
        ? {
            ...current,
            offset: Math.max(0, Math.min(Math.max(0, diffLines.length - diffRows), current.offset + lines)),
          }
        : current,
    );
  };

  const toggleSection = (key: string) => {
    setFoldToggles((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    setSelectedToggle(key);
  };

  const cycleToggle = () => {
    if (!toggleKeys.length) return;
    const currentIndex = selectedToggle ? toggleKeys.indexOf(selectedToggle) : -1;
    const next = toggleKeys[(currentIndex + 1) % toggleKeys.length] ?? null;
    setSelectedToggle(next);
    setFocus("fold");
    const lineIndex = transcriptLines.findIndex((line) => line.toggleKey === next);
    if (lineIndex >= 0 && (lineIndex < transcript.start || lineIndex >= transcript.end)) {
      setTranscriptOffset(Math.max(0, transcript.bottomStart - lineIndex));
    }
  };

  const openDiff = (file: WorkspaceFile | undefined) => {
    if (!file) return;
    setDiff({ file, value: null, loading: true, error: null, offset: 0 });
    setFocus("diff");
    void readWorkspaceDiff(state.cwd, file)
      .then((value) => setDiff((current) => (current?.file.path === file.path ? { ...current, value, loading: false } : current)))
      .catch((error: unknown) =>
        setDiff((current) =>
          current?.file.path === file.path
            ? { ...current, loading: false, error: errorMessage(error) }
            : current,
        ),
      );
  };

  const runGitAction = (action: () => Promise<unknown>, success: string) => {
    if (gitBusy) return;
    setGitBusy(true);
    setGitNotice(null);
    void action()
      .then(async () => {
        setGitNotice(success);
        await refreshWorkspace();
      })
      .catch((error: unknown) => setGitNotice(errorMessage(error)))
      .finally(() => setGitBusy(false));
  };

  const toggleSelectedStage = () => {
    if (!selectedFile) return;
    const staged = (selectedFile.status[0] ?? " ") !== " " && selectedFile.status !== "??";
    runGitAction(
      () =>
        staged
          ? unstageWorkspaceFile(state.cwd, selectedFile.path)
          : stageWorkspaceFile(state.cwd, selectedFile.path),
      staged ? `Unstaged ${selectedFile.path}` : `Staged ${selectedFile.path}`,
    );
  };

  const showSideView = (view: SideView) => {
    setDiff(null);
    setSideView(view);
    setSideSelected(
      view === "effort"
        ? Math.max(0, state.reasoningEffortOptions.findIndex((option) => option.value === state.reasoningEffort))
        : 0,
    );
    setFocus("side");
  };

  const setEffort = (effort: string | undefined) => {
    if (!effort) return;
    try {
      provider.setReasoningEffort(effort);
      setCommandNotice(`Reasoning effort set to ${effort} for the next turn`);
      showSideView("effort");
      setSideSelected(Math.max(0, state.reasoningEffortOptions.findIndex((option) => option.value === effort)));
    } catch (error) {
      setCommandNotice(errorMessage(error));
      showSideView("effort");
    }
  };

  const refreshCockpitStatus = () => {
    setCommandNotice("Refreshing thread and account state…");
    void Promise.all([provider.syncThread(), provider.refreshStatus()])
      .then(() => setCommandNotice("Thread and account state refreshed"))
      .catch((error: unknown) => setCommandNotice(errorMessage(error)));
  };

  const executeSlash = (value: string) => {
    const parsed = parseSlashCommand(value);
    if (!parsed) {
      setCommandNotice(`Unknown command: ${value.trim()}`);
      showSideView("help");
      setInput("");
      setCursor(0);
      return;
    }
    setInput("");
    setCursor(0);
    setCommandNotice(null);
    switch (parsed.name) {
      case "help":
        showSideView("help");
        return;
      case "status":
        showSideView("status");
        void provider.refreshStatus().catch((error: unknown) => setCommandNotice(errorMessage(error)));
        return;
      case "usage":
        showSideView("usage");
        setCommandNotice("Refreshing account usage…");
        void provider.refreshStatus()
          .then(() => setCommandNotice("Account usage refreshed"))
          .catch((error: unknown) => setCommandNotice(errorMessage(error)));
        return;
      case "reasoning":
        if (parsed.argument) setEffort(parsed.argument.toLowerCase());
        else showSideView("effort");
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
      case "sync":
        showSideView("status");
        refreshCockpitStatus();
        return;
      case "quit":
        provider.close();
        exit();
    }
  };

  useInput((typed, key) => {
    const mouse = parseMouseInput(typed);
    if (mouse) {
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
          else setGitSelected((selected) => clamp(selected + Math.sign(direction), 0, state.workspaceFiles.length - 1));
        } else {
          scrollTranscript(-direction);
        }
        return;
      }
      if (mouse.action === "press" && mouse.button === 0) {
        if (wide && mouse.x > chatWidth + 1) {
          if (visibleSideView) {
            setFocus("side");
          } else if (diff) {
            if (mouse.y <= 3) {
              setDiff(null);
              setFocus("composer");
            } else {
              setFocus("diff");
            }
          } else {
            const fileIndex = gitListStart + mouse.y - GIT_FIRST_FILE_Y;
            if (fileIndex >= 0 && fileIndex < state.workspaceFiles.length) {
              setGitSelected(fileIndex);
              openDiff(state.workspaceFiles[fileIndex]);
            } else {
              setFocus("git");
            }
          }
        } else {
          const visibleIndex = mouse.y - BODY_FIRST_CONTENT_Y;
          const line = transcript.lines[visibleIndex];
          if (line?.toggleKey) toggleSection(line.toggleKey);
          else setFocus("chat");
        }
      }
      return;
    }

    if (threadPicker) {
      if (key.escape || (key.ctrl && typed === "c")) setThreadPicker(null);
      else if (!threadPicker.loading && key.upArrow) {
        setThreadPicker((current) =>
          current ? { ...current, selected: clamp(current.selected - 1, 0, current.threads.length - 1) } : current,
        );
      } else if (!threadPicker.loading && key.downArrow) {
        setThreadPicker((current) =>
          current ? { ...current, selected: clamp(current.selected + 1, 0, current.threads.length - 1) } : current,
        );
      } else if (!threadPicker.loading && key.return) switchThread(threadPicker.threads[threadPicker.selected]);
      else if (!threadPicker.loading && /^[1-9]$/.test(typed)) switchThread(threadPicker.threads[Number(typed) - 1]);
      return;
    }

    if (key.ctrl && typed === "t") {
      openThreadPicker();
      return;
    }
    if (key.ctrl && typed === "g" && wide) {
      setFocus("git");
      return;
    }
    if (key.ctrl && typed === "c") {
      if (state.activeTurnId) void provider.interrupt().catch(reportError);
      else {
        provider.close();
        exit();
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
        const command = parseSlashCommand(input) ? input : commandMatches[sideSelected] ? slashCompletion(commandMatches[sideSelected]) : input;
        executeSlash(command);
      } else {
        editInput(typed, key, input, cursor, setInput, setCursor);
      }
      return;
    }

    if (sideView && focus === "side") {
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
      } else if (sideView === "effort" && key.upArrow) {
        setSideSelected((selected) => clamp(selected - 1, 0, state.reasoningEffortOptions.length - 1));
      } else if (sideView === "effort" && key.downArrow) {
        setSideSelected((selected) => clamp(selected + 1, 0, state.reasoningEffortOptions.length - 1));
      } else if (sideView === "effort" && key.return) {
        setEffort(state.reasoningEffortOptions[sideSelected]?.value);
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
      else if (key.pageDown) focus === "chat" ? scrollTranscript(-conversationRows) : scrollDiff(diffRows);
      return;
    }

    if (focus === "git") {
      if (key.escape) setFocus("composer");
      else if (key.upArrow) setGitSelected((selected) => clamp(selected - 1, 0, state.workspaceFiles.length - 1));
      else if (key.downArrow) setGitSelected((selected) => clamp(selected + 1, 0, state.workspaceFiles.length - 1));
      else if (key.return) openDiff(selectedFile);
      else if (typed === "s") toggleSelectedStage();
      else if (typed === "a") runGitAction(() => stageAllWorkspaceFiles(state.cwd), "Staged all changes");
      else if (typed === "u") runGitAction(() => unstageAllWorkspaceFiles(state.cwd), "Unstaged all changes");
      else if (typed === "r") void refreshWorkspace();
      else if (typed === "c") {
        setComposerMode("commit");
        setInput("");
        setCursor(0);
      }
      return;
    }

    if (key.tab) {
      cycleToggle();
      return;
    }
    if (focus === "fold" && typed === " " && selectedToggle) {
      toggleSection(selectedToggle);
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
      if (focus === "fold" || focus === "chat") setFocus("composer");
      else if (state.activeTurnId) void provider.interrupt().catch(reportError);
      return;
    }
    if (key.return) {
      submit();
      return;
    }
    editInput(typed, key, input, cursor, setInput, setCursor);
  });

  return (
    <Box flexDirection="column" width={size.width} height={displayHeight} overflow="hidden">
      <Header state={state} width={size.width} syncError={syncError} />
      {threadPicker ? (
        <ThreadPicker picker={threadPicker} currentThreadId={state.threadId} height={Math.max(8, displayHeight - 2)} />
      ) : (
        <Box flexGrow={1} flexBasis={0} minHeight={0} overflow="hidden" flexDirection="row" gap={wide ? 1 : 0}>
          <Box width={chatWidth} minHeight={0} overflow="hidden">
            {!wide && visibleSideView ? (
              <SidePanelView
                view={visibleSideView}
                state={state}
                commands={commandMatches}
                selected={sideSelected}
                notice={commandNotice}
              />
            ) : (
              <ConversationPanel transcript={transcript} selectedToggle={selectedToggle} focused={focus === "chat" || focus === "fold"} />
            )}
          </Box>
          {wide ? (
            <Box width={sideWidth} minHeight={0} overflow="hidden">
              {visibleSideView ? (
                <SidePanelView
                  view={visibleSideView}
                  state={state}
                  commands={commandMatches}
                  selected={sideSelected}
                  notice={commandNotice}
                />
              ) : diff ? (
                <DiffPanel diff={diff} lines={visibleDiffLines} start={diff.offset} total={diffLines.length} focused={focus === "diff"} />
              ) : (
                <GitPanel
                  state={state}
                  selected={gitSelected}
                  height={bodyRows}
                  focused={focus === "git"}
                  busy={gitBusy}
                  notice={gitNotice}
                />
              )}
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
          mode={composerMode}
          busy={gitBusy}
        />
      )}
      <Text dimColor wrap="truncate">
        {footerText(threadPicker, state, diff, focus, visibleSideView)}
      </Text>
    </Box>
  );
};

const Header = ({ state, width, syncError }: { state: CockpitState; width: number; syncError: string | null }) => {
  const usage = state.tokenUsage;
  const context = usage?.contextWindow && usage.contextWindow > 0
    ? `${Math.min(100, Math.round((usage.used / usage.contextWindow) * 100))}% ctx`
    : "ctx —";
  const running = state.turnStatus === "inProgress";
  const status = running ? "● RUNNING" : state.turnStatus === "connecting" ? "◌ CONNECTING" : "○ IDLE";
  const synced = state.transport === "shared"
    ? syncError
      ? "sync error"
      : state.lastSyncedAt
        ? "cloud synced"
        : "shared ready"
    : state.transport === "private"
      ? "private"
      : "connecting";
  const value = [
    "AGENT COCKPIT",
    status,
    workspaceName(state.cwd),
    "Codex",
    state.model,
    `effort ${state.reasoningEffort ?? "—"}`,
    compactRateLimits(state),
    state.workspaceBranch || "no branch",
    `${state.workspaceFiles.length} changed`,
    context,
    synced,
  ].filter(Boolean).join("  │  ");
  return (
    <Box width={width}>
      <Text bold color={running ? "yellow" : state.turnStatus === "connecting" ? "cyan" : "green"} wrap="truncate">{value}</Text>
    </Box>
  );
};

const SidePanelView = ({
  view,
  state,
  commands,
  selected,
  notice,
}: {
  view: SideView | "autocomplete";
  state: CockpitState;
  commands: SlashCommand[];
  selected: number;
  notice: string | null;
}) => {
  if (view === "autocomplete") return <SlashAutocomplete commands={commands} selected={selected} notice={notice} />;
  if (view === "help") return <SlashHelp notice={notice} />;
  if (view === "effort") return <EffortPanel state={state} selected={selected} notice={notice} />;
  return <StatusPanel state={state} usageOnly={view === "usage"} notice={notice} />;
};

const SlashAutocomplete = ({ commands, selected, notice }: { commands: SlashCommand[]; selected: number; notice: string | null }) => (
  <Panel title="SLASH COMMANDS · autocomplete" borderColor="magenta">
    <Text dimColor>↑/↓ select · Tab complete · Enter run · Esc cancel</Text>
    {commands.length ? commands.map((command, index) => (
      <Text key={command.name} bold={index === selected} color={index === selected ? "magenta" : "cyan"} {...(index === selected ? { backgroundColor: "#34203f" } : {})}>
        {index === selected ? "›" : " "} /{command.name}{command.argument ? ` ${command.argument}` : ""} · {command.description}
      </Text>
    )) : <Text color="yellow">No matching cockpit command. Press Enter for help.</Text>}
    {notice ? <Text color="yellow">{notice}</Text> : null}
  </Panel>
);

const SlashHelp = ({ notice }: { notice: string | null }) => (
  <Panel title="HELP · cockpit slash commands" borderColor="magenta">
    <Text dimColor>These are native cockpit actions; they are never sent as prompt text.</Text>
    {SLASH_COMMANDS.map((command) => (
      <Text key={command.name}><Text bold color="cyan">/{command.name}{command.argument ? ` ${command.argument}` : ""}</Text> · {command.description}</Text>
    ))}
    {notice ? <Text color="yellow">{notice}</Text> : null}
  </Panel>
);

const StatusPanel = ({ state, usageOnly, notice }: { state: CockpitState; usageOnly: boolean; notice: string | null }) => {
  const usage = state.tokenUsage;
  const contextRemaining = usage?.contextWindow
    ? Math.max(0, usage.contextWindow - usage.used)
    : null;
  return (
    <Panel title={usageOnly ? "USAGE · ChatGPT account" : "STATUS · live Codex session"} borderColor="cyan">
      {!usageOnly ? (
        <>
          <StatusRow label="WORKSPACE" value={state.cwd} />
          <StatusRow label="MODEL" value={state.model} />
          <StatusRow label="EFFORT" value={state.reasoningEffort ?? "loading"} />
          <StatusRow label="TURN" value={state.activeTurnId ? "● running" : "○ idle"} />
          <StatusRow label="THREAD" value={state.threadId ?? "connecting"} />
          <StatusRow label="TRANSPORT" value={state.transport === "shared" ? "shared daemon · remote continuity" : state.transport ?? "connecting"} />
          <StatusRow label="SYNC" value={state.lastSyncedAt ? `updated ${relativeTime(Math.floor(state.lastSyncedAt / 1_000))}` : "waiting for first persisted sync"} />
          <StatusRow
            label="CONTEXT"
            value={usage?.contextWindow
              ? `${formatCount(contextRemaining ?? 0)} remaining · ${formatCount(usage.used)} used / ${formatCount(usage.contextWindow)}`
              : "waiting for token usage"}
          />
        </>
      ) : null}
      <Text bold color="magenta">ACCOUNT USAGE REMAINING</Text>
      <RateLimitRow label="PRIMARY" window={state.rateLimits?.primary ?? null} />
      <RateLimitRow label="SECONDARY" window={state.rateLimits?.secondary ?? null} />
      {state.rateLimits?.planType ? <StatusRow label="PLAN" value={state.rateLimits.planType} /> : null}
      {!state.rateLimits ? <Text dimColor>Usage is unavailable until Codex returns an authenticated account snapshot.</Text> : null}
      {notice ? <Text color="yellow">{notice}</Text> : null}
      <Text dimColor>Use /reasoning to change effort · /sync to refresh now · Esc to close</Text>
    </Panel>
  );
};

const StatusRow = ({ label, value }: { label: string; value: string }) => (
  <Text><Text bold color="blue">{label}</Text> · {value}</Text>
);

const RateLimitRow = ({ label, window }: { label: string; window: RateLimitWindow | null }) => (
  <Text color={window && rateRemaining(window) <= 20 ? "yellow" : "green"}>
    <Text bold color="blue">{label}</Text> · {window ? `${rateWindowName(window)} · ${rateRemaining(window)}% remaining${window.resetsAt ? ` · resets ${formatReset(window.resetsAt)}` : ""}` : "unavailable"}
  </Text>
);

const EffortPanel = ({ state, selected, notice }: { state: CockpitState; selected: number; notice: string | null }) => (
  <Panel title="REASONING EFFORT · next turn" borderColor="magenta">
    <Text>Current: <Text bold color="magenta">{state.reasoningEffort ?? "loading"}</Text></Text>
    <Text dimColor>↑/↓ select · Enter apply · or /reasoning high · Esc close</Text>
    {state.reasoningEffortOptions.length ? state.reasoningEffortOptions.map((option, index) => {
      const active = option.value === state.reasoningEffort;
      const highlighted = index === selected;
      return (
        <Box key={option.value} flexDirection="column" minHeight={2}>
          <Text bold={highlighted} color={highlighted ? "magenta" : active ? "green" : "cyan"} {...(highlighted ? { backgroundColor: "#34203f" } : {})}>
            {highlighted ? "›" : " "} {option.value}{active ? " · current" : ""}
          </Text>
          <Text dimColor>  {option.description || "Supported by the current model"}</Text>
        </Box>
      );
    }) : <Text color="yellow">Waiting for the model's supported effort levels…</Text>}
    {state.activeTurnId ? <Text color="yellow">The active turn keeps its existing effort; this applies when the next turn starts.</Text> : null}
    {notice ? <Text color="yellow">{notice}</Text> : null}
  </Panel>
);

export const ConversationPanel = ({
  transcript,
  selectedToggle,
  focused,
}: {
  transcript: TranscriptViewport;
  selectedToggle: string | null;
  focused: boolean;
}) => {
  const position = transcript.total ? `${transcript.start + 1}–${transcript.end}/${transcript.total}` : "empty";
  const scroll = `${transcript.start > 0 ? "↑ older" : ""}${transcript.start > 0 && transcript.end < transcript.total ? " · " : ""}${transcript.end < transcript.total ? "↓ newer" : ""}`;
  return (
    <Panel title={`THREAD ${position}${scroll ? ` · ${scroll}` : ""}`} borderColor={focused ? "cyan" : "gray"}>
      {transcript.lines.length ? (
        transcript.lines.map((line) => (
          <TranscriptRow key={line.id} line={line} selected={line.toggleKey === selectedToggle} />
        ))
      ) : (
        <Text dimColor>Type a request below to begin.</Text>
      )}
    </Panel>
  );
};

const TranscriptRow = ({ line, selected }: { line: TranscriptLine; selected: boolean }) => {
  const colors = toneColors(line.tone);
  if (line.kind !== "content") {
    return (
      <Text bold={line.kind === "section"} color={colors.accent} {...(selected ? { backgroundColor: "#2d344d" } : {})} wrap="truncate">
        {line.text}
      </Text>
    );
  }
  return (
    <Box width="100%" minHeight={1} backgroundColor={colors.background} overflow="hidden">
      <Text color={colors.text} wrap="truncate">{line.text}</Text>
    </Box>
  );
};

const GitPanel = ({
  state,
  selected,
  height,
  focused,
  busy,
  notice,
}: {
  state: CockpitState;
  selected: number;
  height: number;
  focused: boolean;
  busy: boolean;
  notice: string | null;
}) => {
  const capacity = Math.max(1, height - 6);
  const start = clamp(selected - capacity + 1, 0, Math.max(0, state.workspaceFiles.length - capacity));
  const visible = state.workspaceFiles.slice(start, start + capacity);
  return (
    <Panel title={`GIT · ${state.workspaceBranch || "not a repository"}`} borderColor={focused ? "cyan" : "gray"}>
      <Text dimColor wrap="truncate">↵ diff · s stage · a all · u clear · c commit</Text>
      {state.workspaceFiles.length ? visible.map((file, index) => {
        const absoluteIndex = start + index;
        const active = absoluteIndex === selected;
        return (
          <Text key={`${file.status}-${file.path}`} bold={active} color={gitColor(file.status)} {...(active ? { backgroundColor: "#26354b" } : {})} wrap="truncate">
            {active ? "›" : " "} {file.status} {file.path}
          </Text>
        );
      }) : <Text color="green">✓ Clean worktree</Text>}
      {busy ? <Text color="cyan">● Git operation running</Text> : null}
      {notice ? <Text color={notice.toLowerCase().includes("error") ? "red" : "yellow"} wrap="truncate">{notice}</Text> : null}
      {state.warnings.slice(-2).map((warning, index) => <Text key={`${warning}-${index}`} color="yellow" wrap="truncate">! {warning}</Text>)}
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
    title={`[x] DIFF · ${diff.file.path}${diff.value ? ` · +${diff.value.additions} -${diff.value.deletions}` : ""} · ${total ? `${start + 1}–${Math.min(total, start + lines.length)}/${total}` : "empty"}`}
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
  const color = value.startsWith("+") && !value.startsWith("+++")
    ? "green"
    : value.startsWith("-") && !value.startsWith("---")
      ? "red"
      : value.startsWith("@@")
        ? "magenta"
        : value.startsWith("diff ") || value.startsWith("+++") || value.startsWith("---")
          ? "cyan"
          : "white";
  return <Text color={color} wrap="truncate">{value || " "}</Text>;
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
  mode: ComposerMode;
  busy: boolean;
}

const PromptArea = ({ state, pending, question, questionIndex, questionCount, input, cursor, width, mode, busy }: PromptAreaProps) => {
  if (pending && pending.kind !== "userInput") {
    return (
      <Box borderStyle="round" borderColor="yellow" paddingX={1} flexDirection="column" width={width}>
        <Text bold color="yellow">{pending.title}</Text>
        <Text wrap="truncate">{pending.detail}</Text>
        <Text><Text bold color="green">[a]</Text> allow once  <Text bold color="green">[s]</Text> allow session  <Text bold color="red">[d]</Text> decline  <Text bold>[x]</Text> cancel</Text>
      </Box>
    );
  }
  if (pending?.kind === "userInput" && question) {
    return (
      <Box borderStyle="round" borderColor="yellow" paddingX={1} flexDirection="column" width={width}>
        <Text bold color="yellow">{question.header} ({questionIndex + 1}/{questionCount})</Text>
        <Text>{question.question}</Text>
        {question.options.slice(0, 9).map((option, index) => (
          <Text key={option.label}><Text bold color="cyan">[{index + 1}] {option.label}</Text><Text dimColor> — {option.description}</Text></Text>
        ))}
        <Text><Text bold>&gt; </Text>{renderInput(input, cursor, question.isSecret)}</Text>
      </Box>
    );
  }
  const committing = mode === "commit";
  const commanding = !committing && input.startsWith("/");
  return (
    <Box borderStyle="round" borderColor={committing ? "yellow" : commanding ? "magenta" : state.activeTurnId ? "cyan" : "gray"} paddingX={1} width={width}>
      <Text bold color={committing ? "yellow" : commanding ? "magenta" : state.threadId ? "green" : "yellow"}>
        {committing ? "commit" : commanding ? "command" : state.activeTurnId ? "steer" : "prompt"} ›{" "}
      </Text>
      <Text>{renderInput(input, cursor, false)}</Text>
      {!state.threadId ? <Text dimColor> connecting…</Text> : null}
      {busy ? <Text dimColor> working…</Text> : null}
    </Box>
  );
};

const Panel = ({ title, children, borderColor = "gray" }: { title: string; children: ReactNode; borderColor?: string }) => (
  <Box borderStyle="round" borderColor={borderColor} paddingX={1} flexDirection="column" flexGrow={1} flexBasis={0} flexShrink={1} minHeight={0} overflow="hidden">
    <Box flexShrink={0}><Text bold color="blue" wrap="truncate">{title}</Text></Box>
    {children}
  </Box>
);

const ThreadPicker = ({ picker, currentThreadId, height }: { picker: ThreadPickerState; currentThreadId: string | null; height: number }) => {
  const capacity = Math.max(1, Math.floor((height - 4) / 2));
  const start = Math.min(Math.max(0, picker.selected - capacity + 1), Math.max(0, picker.threads.length - capacity));
  const visible = picker.threads.slice(start, start + capacity);
  return (
    <Panel title="THREADS · recent across workspaces">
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
            <Text bold={selected} color={selected ? "cyan" : current ? "green" : "white"} {...(selected ? { backgroundColor: "#173149" } : {})} wrap="truncate">
              {selected ? "›" : " "} {absoluteIndex < 9 ? `${absoluteIndex + 1} ` : "  "}{thread.isPinned ? "◆ " : ""}{workspaceName(thread.cwd)} · {oneLine(thread.name || thread.preview || "Untitled thread")}{current ? " · current" : ""}{running ? " · ● running" : ""}
            </Text>
            <Text dimColor wrap="truncate">{oneLine(thread.preview || thread.id)} · {relativeTime(thread.updatedAt)}</Text>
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
        return { label: String(value.label ?? "Option"), description: String(value.description ?? "") };
      }),
    };
  });
};

const editInput = (
  typed: string,
  key: { leftArrow: boolean; rightArrow: boolean; backspace: boolean; delete: boolean; ctrl: boolean; meta: boolean },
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
    setInput((value) => `${value.slice(0, cursor)}${typed}${value.slice(cursor)}`);
    setCursor((value) => value + typed.length);
  }
};

const renderInput = (value: string, cursor: number, secret: boolean): string => {
  const visible = secret ? "•".repeat(value.length) : value;
  return `${visible.slice(0, cursor)}█${visible.slice(cursor)}`;
};

const toneColors = (tone: TranscriptTone): { accent: string; background: string; text: string } => {
  if (tone === "user") return { accent: "#ffb454", background: "#35220f", text: "#fff0d2" };
  if (tone === "assistant") return { accent: "#59c2ff", background: "#10283a", text: "#e4f4ff" };
  if (tone === "plan") return { accent: "#c792ea", background: "#251b33", text: "#f1ddff" };
  if (tone === "reasoning") return { accent: "#ffd166", background: "#302710", text: "#fff2bf" };
  if (tone === "activity") return { accent: "#78dba9", background: "#132b22", text: "#ddffed" };
  return { accent: "gray", background: "#1d1d29", text: "white" };
};

const buildDiffLines = (value: string, width: number): string[] =>
  value.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n").flatMap((line) => wrapText(line, width));

const gitColor = (status: string): string =>
  status === "??" || status.includes("A") ? "green" : status.includes("D") ? "red" : "yellow";

const footerText = (
  picker: ThreadPickerState | null,
  state: CockpitState,
  diff: DiffState | null,
  focus: Focus,
  sideView: SideView | "autocomplete" | null,
): string => {
  if (picker) return "↑/↓ select · Enter resume · 1–9 quick select · Esc close";
  if (sideView === "autocomplete") return "↑/↓ command · Tab autocomplete · Enter run · Esc cancel";
  if (sideView === "effort") return "↑/↓ effort · Enter apply for next turn · / opens commands · Esc close";
  if (sideView) return "/ opens commands · Esc close panel";
  if (diff) return `← chat / → diff · ↑/↓ scroll ${focus} · PgUp/PgDn page · Esc/q close diff`;
  if (focus === "git") return "↑/↓ select · Enter diff · s stage toggle · a stage all · u unstage all · c commit · Esc chat";
  return `${state.activeTurnId ? "Esc/Ctrl-C interrupt" : "Ctrl-C exit"} · Enter ${state.activeTurnId ? "steer" : "send"} · / commands · wheel/↑↓ scroll · Tab folds · Ctrl-G git · Ctrl-T threads`;
};

const compactRateLimits = (state: CockpitState): string => {
  const windows = [state.rateLimits?.primary, state.rateLimits?.secondary].filter(
    (window): window is RateLimitWindow => Boolean(window),
  );
  return windows.map((window) => `${rateWindowName(window)} ${rateRemaining(window)}% left`).join(" · ");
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
const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);
