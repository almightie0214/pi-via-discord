import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "@pi-via-discord/config";
import {
  createMetricsRegistry,
  createNoopLogger,
} from "@pi-via-discord/observability";
import { compilePatterns } from "@pi-via-discord/redaction";
import {
  type AuditContext,
  type Database,
  MIGRATIONS_DIR,
  createInboxRepo,
  createMessageCursorRepo,
  createProjectRepo,
  createWorkspaceRepo,
  openDatabase,
  pad19,
  runMigrations,
} from "@pi-via-discord/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  builtinNLPatterns,
  createAttachmentProcessor,
  createDebounceWindow,
  createLaneRouter,
  createMessagePipeline,
  createNLClassifier,
  type IncomingMessage,
  type MessagePipeline,
} from "../../src/message-pipeline/index.js";
import type {
  ControlBus,
  JobDispatcher,
} from "../../src/message-pipeline/index.js";
import type {
  PairingService,
  AuthorizationResult,
} from "../../src/pairing/index.js";
import type { ProjectService } from "../../src/project/index.js";
import type { WorkspaceService } from "../../src/workspace/index.js";

const GUILD = "555555555555555555";
const CHANNEL = "777777777777777777";
const THREAD = "888888888888888888";
const PROJECT_ID = "01HPROJECTAAAAAAAAAAAAAAAA";
const WS_ID = "01HWSAAAAAAAAAAAAAAAAAAAAA";
const OWNER = "999999999999999999";

const TEST_AUDIT: AuditContext = { source: "test", actor: "test:pipeline" };

function buildConfig(): Config {
  return {
    discord: {
      token: "t",
      applicationId: "111111111111111111",
      messageContentMode: "required",
    },
    pi: {},
    paths: { home: "/tmp/pid" },
    pairing: {
      autoEnrollFirstGuild: false,
      allowDmCode: true,
      dmCodeTtlMs: 300_000,
    },
    platform: { mode: "windows-native" },
    security: { bannedRepoPathPrefixes: [] },
    git: {
      protectedBranches: ["main"],
      protectedBranchPolicy: "block_with_override",
      commitAuthor: "user",
      botIdentity: { name: "b", email: "b@x" },
      discordUserMapping: {},
      commitTrailer: { enabled: false },
      autoInitSubmodules: false,
    },
    storage: {},
    workspace: { maxActive: 0 },
    project: {
      threadAutoArchiveMinutes: 1440,
      autoAdoptThread: false,
      forumTagMapping: { enabled: false, tagToBaseBranch: {} },
    },
    policy: {
      gitHooks: {
        hooksToInstall: ["pre-push"],
        installMode: "auto",
        failOpenOnError: false,
      },
    },
    message: {
      debounceMs: 50,
      maxBatchMessages: 20,
      maxBatchChars: 8000,
      reactionaryShortIgnore: {
        enabled: true,
        maxLength: 6,
        patterns: ["ok"],
      },
      attachments: {
        enabled: true,
        maxBytesPerMessage: 10_000_000,
        filenameMaxLen: 100,
        image: { include: true, maxBytes: 5_000_000 },
        text: { include: true, maxBytes: 200_000 },
        code: { include: true, maxBytes: 200_000 },
        vectorText: { include: false },
        archive: { include: false },
        binary: { include: false },
      },
    },
    nl: {
      destructiveConfidenceMin: 0.85,
      ambiguousFallback: "explain_only",
    },
  };
}

function fakePairing(role: "owner" | "contributor" | null = "owner"): PairingService {
  return {
    isPaired: () => true,
    authorize: (): AuthorizationResult =>
      role === null
        ? {
            authorized: false,
            role: null,
            reason: "not_owner_not_collab",
          }
        : { authorized: true, role },
  } as unknown as PairingService;
}

interface Harness {
  db: Database;
  homeDir: string;
  pipeline: MessagePipeline;
  cleanup: () => Promise<void>;
  dispatchedRead: number;
  dispatchedMutate: number;
  controlDispatched: number;
  setRole: (
    role: "owner" | "contributor" | "viewer" | null,
  ) => void;
}

async function setupHarness(opts: {
  pairingRole?: "owner" | "contributor" | "viewer" | null;
  workspaceStatus?:
    | "creating"
    | "active"
    | "failed_create"
    | "closed"
    | "quarantined"
    | "orphaned"
    | "ignored";
  insertWorkspace?: boolean;
} = {}): Promise<Harness> {
  const homeDir = await mkdtemp(path.join(tmpdir(), "pi-via-discord-mp-"));
  const dbPath = path.join(homeDir, "test.sqlite");
  const db = await openDatabase({ path: dbPath });
  await runMigrations({
    db,
    migrationsDir: MIGRATIONS_DIR,
    backupBeforeApply: false,
  });

  const projects = createProjectRepo(db);
  projects.insert({
    id: PROJECT_ID,
    guildId: GUILD,
    channelId: CHANNEL,
    name: "test-project",
    type: "text",
    repoPath: "C:\\repo",
    originUrl: null,
    canonicalRemote: "origin",
    mainBranch: "main",
    runtimeMode: "windows-native",
  });

  const workspaces = createWorkspaceRepo(db);
  if (opts.insertWorkspace !== false) {
    workspaces.insertCreating({
      id: WS_ID,
      projectId: PROJECT_ID,
      threadId: THREAD,
      threadName: "thread-x",
      branchName: "discord/888-x",
      worktreePath: "",
      baseBranch: "main",
      origin: "task_start",
      createdBy: OWNER,
    });
    const status = opts.workspaceStatus ?? "active";
    if (status === "active") {
      db.withAuditContext(TEST_AUDIT, () =>
        workspaces.transitionToActive(WS_ID),
      );
    } else if (status === "failed_create") {
      db.withAuditContext(TEST_AUDIT, () =>
        workspaces.transitionToFailedCreate(WS_ID, "test"),
      );
    } else if (status === "closed") {
      db.withAuditContext(TEST_AUDIT, () => {
        workspaces.transitionToActive(WS_ID);
        workspaces.transitionToClosed(WS_ID);
      });
    } else if (status === "ignored") {
      db.withAuditContext(TEST_AUDIT, () =>
        workspaces.transitionToIgnored(WS_ID),
      );
    } else if (status === "creating") {
      // already in creating
    }
  }

  const config = buildConfig();
  const logger = createNoopLogger();
  const metrics = createMetricsRegistry();
  let currentRole: "owner" | "contributor" | "viewer" | null =
    opts.pairingRole ?? "owner";
  const pairing: PairingService = {
    isPaired: () => true,
    authorize: (): AuthorizationResult => {
      if (currentRole === null) {
        return {
          authorized: false,
          role: null,
          reason: "not_owner_not_collab",
        };
      }
      return { authorized: true, role: currentRole };
    },
  } as unknown as PairingService;
  const project: ProjectService = {
    getByChannel: (_g, c) =>
      c === CHANNEL ? projects.getById(PROJECT_ID) : null,
    getById: (id) => projects.getById(id),
  } as unknown as ProjectService;
  const workspace: WorkspaceService = {
    getByThread: (threadId) =>
      threadId === THREAD ? workspaces.getById(WS_ID) : null,
    getById: (id) => workspaces.getById(id),
    incrementIgnoredMessageCount: (id) =>
      workspaces.incrementIgnoredMessageCount(id),
    tryAdoptThread: async () => ({
      ok: false,
      reason: "channel_not_bound",
    }),
  } as unknown as WorkspaceService;

  let dispatchedRead = 0;
  let dispatchedMutate = 0;
  let controlDispatched = 0;
  const jobDispatcher: JobDispatcher = {
    dispatchReadJob: async () => {
      dispatchedRead += 1;
    },
    dispatchMutateJob: async () => {
      dispatchedMutate += 1;
    },
  };
  const controlBus: ControlBus = {
    dispatch: async () => {
      controlDispatched += 1;
    },
  };

  const pipeline = createMessagePipeline({
    db,
    config,
    logger,
    metrics,
    pairing,
    workspace,
    project,
    nlClassifier: createNLClassifier({
      patterns: builtinNLPatterns,
      config,
    }),
    laneRouter: createLaneRouter({ config, logger }),
    debounce: createDebounceWindow({ config, logger }),
    attachments: createAttachmentProcessor({
      config,
      redaction: compilePatterns([]),
      logger,
    }),
    jobDispatcher,
    controlBus,
  });

  const cleanup = async () => {
    db.close();
    await sleep(50);
    await rm(homeDir, { recursive: true, force: true }).catch(() => {});
  };

  return {
    db,
    homeDir,
    pipeline,
    cleanup,
    get dispatchedRead() {
      return dispatchedRead;
    },
    get dispatchedMutate() {
      return dispatchedMutate;
    },
    get controlDispatched() {
      return controlDispatched;
    },
    setRole(role) {
      currentRole = role;
    },
  };
}

function makeMessage(
  over: Partial<IncomingMessage> & { messageId: string },
): IncomingMessage {
  return {
    messageId: over.messageId,
    channelId: over.channelId ?? THREAD,
    channelType: over.channelType ?? "THREAD_PUBLIC",
    parentChannelId: over.parentChannelId ?? CHANNEL,
    guildId: over.guildId ?? GUILD,
    authorId: over.authorId ?? OWNER,
    isBot: over.isBot ?? false,
    isWebhook: over.isWebhook ?? false,
    content: over.content ?? "hello",
    attachments: over.attachments ?? [],
    mentionsBot: over.mentionsBot ?? false,
    ...(over.forumTags ? { forumTags: over.forumTags } : {}),
    ...(over.threadName ? { threadName: over.threadName } : {}),
    ...(over.source ? { source: over.source } : {}),
  };
}

describe("MessagePipeline — ingest", () => {
  let h: Harness;
  afterEach(async () => {
    await h.cleanup();
  });

  it("ignores bot messages but still advances the cursor", async () => {
    h = await setupHarness();
    const inbox = createInboxRepo(h.db);
    const cursors = createMessageCursorRepo(h.db);
    const r = await h.pipeline.ingest(
      makeMessage({ messageId: "1001", isBot: true }),
    );
    expect(r.kind).toBe("ignored");
    if (r.kind === "ignored") expect(r.reason).toBe("bot_message");
    expect(inbox.getById(pad19("1001"))).toBeNull();
    expect(cursors.get(THREAD)?.lastSeenSnowflake).toBe(pad19("1001"));
  });

  it("ignores unauthorized users and increments workspace ignored counter", async () => {
    h = await setupHarness();
    h.setRole(null);
    const inbox = createInboxRepo(h.db);
    const workspaces = createWorkspaceRepo(h.db);
    const before = workspaces.getById(WS_ID)?.ignoredMessageCount ?? 0;
    const r = await h.pipeline.ingest(makeMessage({ messageId: "1002" }));
    expect(r.kind).toBe("ignored");
    if (r.kind === "ignored") expect(r.reason).toBe("unauthorized_user");
    expect(inbox.getById(pad19("1002"))).toBeNull();
    expect(workspaces.getById(WS_ID)?.ignoredMessageCount).toBe(before + 1);
  });

  it("defers messages while the workspace is creating", async () => {
    h = await setupHarness({ workspaceStatus: "creating" });
    const inbox = createInboxRepo(h.db);
    const r = await h.pipeline.ingest(
      makeMessage({ messageId: "1003", content: "commit the changes" }),
    );
    expect(r.kind).toBe("deferred");
    if (r.kind === "deferred") {
      expect(r.reason).toBe("workspace_creating");
    }
    const row = inbox.getById(pad19("1003"));
    expect(row).not.toBeNull();
    expect(row?.lane).toBe("ambiguous");
    expect(row?.workspaceId).toBe(WS_ID);
    expect(row?.ackedAt).toBeNull();
    expect(h.dispatchedMutate).toBe(0);
  });

  it("dispatches mutate via debounce when workspace is active", async () => {
    h = await setupHarness();
    const r = await h.pipeline.ingest(
      makeMessage({ messageId: "1004", content: "commit the changes" }),
    );
    expect(r.kind).toBe("dispatched");
    if (r.kind === "dispatched") {
      expect(r.lane).toBe("mutate");
    }
    await sleep(120);
    expect(h.dispatchedMutate).toBe(1);
  });

  it("dispatches read immediately", async () => {
    h = await setupHarness();
    const r = await h.pipeline.ingest(
      makeMessage({
        messageId: "1005",
        content: "이 코드가 왜 실패하는지 설명해줘",
      }),
    );
    expect(r.kind).toBe("dispatched");
    if (r.kind === "dispatched") {
      expect(r.lane).toBe("read");
    }
    expect(h.dispatchedRead).toBe(1);
  });

  it("dispatches control immediately", async () => {
    h = await setupHarness();
    const r = await h.pipeline.ingest(
      makeMessage({ messageId: "1006", content: "이 작업 닫아줘" }),
    );
    expect(r.kind).toBe("dispatched");
    if (r.kind === "dispatched") {
      expect(r.lane).toBe("control");
    }
    expect(h.controlDispatched).toBe(1);
  });

  it("rejects DM messages with dm_no_workspace", async () => {
    h = await setupHarness();
    const r = await h.pipeline.ingest(
      makeMessage({
        messageId: "1007",
        channelType: "DM",
        channelId: "dm-1",
      }),
    );
    expect(r.kind).toBe("ignored");
    if (r.kind === "ignored") {
      expect(r.reason).toBe("dm_no_workspace");
    }
  });

  it("rejects messages on root TEXT channel with text_channel_no_thread", async () => {
    h = await setupHarness();
    const r = await h.pipeline.ingest(
      makeMessage({ messageId: "1008", channelType: "TEXT" }),
    );
    expect(r.kind).toBe("ignored");
    if (r.kind === "ignored") {
      expect(r.reason).toBe("text_channel_no_thread");
    }
  });

  it("ingestDelete marks an unacked row as ignored + acked", async () => {
    h = await setupHarness();
    const inbox = createInboxRepo(h.db);
    inbox.insertIfAbsent({
      discordMessageId: pad19("1009"),
      threadId: THREAD,
      workspaceId: WS_ID,
      authorId: OWNER,
      content: "stuff",
      lane: "ambiguous",
    });
    await h.pipeline.ingestDelete({
      messageId: "1009",
      channelId: THREAD,
    });
    const row = inbox.getById(pad19("1009"));
    expect(row?.ackedAt).not.toBeNull();
    expect(row?.lane).toBe("ignored");
  });
});
