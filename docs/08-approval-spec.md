# 08 — Approval

이 문서는 risk classification, approval gate, policy extension, enforcement boundary의 명세다. 설계서 §18 전체를 커버한다.

## 1. 책임 범위

이 패키지는 다음을 한다.

- Tool call / parent 명령의 risk 분류 (`low / medium / high / critical`).
- Action fingerprint 계산 (sha256 deterministic hash).
- Approval request 생성 → Discord button UI 발신 → response 처리.
- Nonce-based button idempotency (같은 button 두 번 클릭, replay 방지).
- Pi의 `extension_ui_request`를 받아 approval gate로 변환 후 응답을 child에 돌려줌.
- Policy extension (`pi-via-discord-policy.ts`) 코드 제공 (child에 inject).
- Enforcement boundary 통합:
  - Path 1: pi tool hook (policy extension via `extension_ui_request`)
  - Path 2: bash command-content inspection (Path 1 policy extension 내부 처리)
  - Path 3: fail-closed boundary (extension unavailable이면 job/startup 중단)
- Time-scoped approval grant (action_only / exact_args / target_ref).
- Approval recovery (parent restart 후 pending 복원).
- Reminder (장시간 미응답 approval).

이 패키지는 다음을 하지 않는다.

- Discord button 자체의 UI 렌더링 (§09).
- pi child spawn (§07).
- Protected branch check 자체 (§11). 본 spec은 ProtectedBranchChecker를 *사용*만.
- 사용자 input의 NL classification (§06).

## 2. 인터페이스 정의

`packages/core/src/approval/index.ts`:

```typescript
export {
  type ApprovalService,
  createApprovalService,
} from "./service.js";

export {
  type RiskClassifier,
  createRiskClassifier,
  type RiskClass,
  type RiskRule,
  builtinRiskRules,
} from "./risk-classifier.js";

export {
  computeActionFingerprint,
  normalizeArgsForFingerprint,
  type FingerprintInput,
  type FingerprintResult,
} from "./fingerprint.js";

export {
  type ApprovalRequest,
  type ApprovalDecision,
  type ApprovalGrant,
  type ApprovalRecord,
  type ExtensionUiRequestHandler,
  type GrantScope,
} from "./types.js";

export {
  policyExtensionSource,
  policyExtensionBuildOpts,
  type PolicyExtensionConfig,
} from "./policy-extension.js";

export {
  ApprovalError,
  ApprovalExpired,
  ApprovalDuplicateNonce,
  ApprovalFingerprintMismatch,
  ApprovalDeniedByPolicy,
} from "./errors.js";
```

### ApprovalService

```typescript
export interface ApprovalService {
  /**
   * pi child로부터 extension_ui_request가 도착했을 때 호출 (DCR-005).
   * 본 메서드는:
   *   1) request의 method 분기:
   *      - Dialog (response 필수): confirm, select, input, editor
   *      - Fire-and-forget (response 무시): notify, setStatus, setWidget, setTitle, set_editor_text
   *   2) dialog 메서드 중 confirm/select/input은 approval gate를 거침.
   *      editor는 pi-via-discord에서 지원하지 않음 — 빈 응답 + error 메시지 반환.
   *   3) fire-and-forget 메서드는 reply renderer로 forward; reply 실패해도 ACK frame은 보냄.
   *   4) approval gate 결과를 RpcExtensionUiResponse로 반환.
   *   5) 알 수 없는 method — warning 로그 + error 응답.
   */
  handleExtensionUiRequest(opts: {
    jobId: string;
    workspaceId: string;
    request: RpcExtensionUiRequest;
    requestedBy: string;
  }): Promise<RpcExtensionUiResponse>;
  
  /**
   * Parent 직접 명령(/git push, /git commit 등)의 approval check.
   * §06의 NL classifier가 destructive 명령으로 분류한 경우 또는 명시 slash command 호출.
   */
  requireApprovalForDirectCommand(opts: {
    workspaceId: string;
    jobId: string | null;       // null이면 standalone command
    action: string;             // "git.push" | "git.force_push" | "bash.rm_rf" 등
    normalizedArgs: Record<string, unknown>;
    targetRef: string | null;   // branch name 또는 path
    requestedBy: string;
  }): Promise<ApprovalDecision>;
  
  /**
   * External changes confirm (integrity check에서 external_changes 감지 시).
   * 일반 approval과 별개 — 빠른 yes/no.
   */
  confirmExternalChanges(opts: {
    workspaceId: string;
    jobId: string;
    details: Record<string, unknown>;
  }): Promise<boolean>;
  
  /**
   * Adopt confirm 처리 (§05 위임).
   */
  // (별도 책임이므로 본 인터페이스 외)
  
  /**
   * Discord button interaction handler. customId 패턴: 
   *   "approval:<approval_id>:<nonce>:<decision>"
   *   "adopt:<adopt_id>:<nonce>:<decision>"
   *   "external_change:<approval_id>:<nonce>:<decision>"
   */
  handleButtonInteraction(opts: {
    customId: string;
    interactionToken: string;       // discord.js interaction id, ack 용
    clickedBy: string;
    messageId: string;
  }): Promise<{ ok: true; replyText: string } | { ok: false; replyText: string }>;
  
  /**
   * Recovery에서 호출. pending approvals를 fingerprint로 다시 발신.
   */
  resumePendingApprovals(): Promise<{ resumed: number; superseded: number }>;
  
  /**
   * Grant 관리.
   */
  grantTimeScoped(opts: {
    workspaceId: string;
    action: string;
    scope: GrantScope;
    actionFingerprint?: string;
    targetRef?: string;
    grantedBy: string;
    durationMs: number;
  }): ApprovalGrant;
  revokeGrant(grantId: string, revokedBy: string, reason: string): void;
  listActiveGrants(workspaceId: string): ApprovalGrant[];
  
  /**
   * Reminder dispatch (호출자가 정기 호출 또는 timer).
   */
  sendReminders(): Promise<{ sent: number; expired: number }>;
}

export type RiskClass = "low" | "medium" | "high" | "critical";

export type GrantScope = "action_only" | "exact_args" | "target_ref";

export interface ApprovalDecision {
  status: "approved" | "denied" | "expired" | "superseded";
  approvalId: string;
  decidedBy: string | null;
  decidedAt: string;
  reason?: string;
}

export interface ApprovalGrant {
  id: string;
  workspaceId: string;
  action: string;
  scope: GrantScope;
  actionFingerprint: string | null;
  targetRef: string | null;
  grantedBy: string;
  grantedAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export interface ApprovalRecord {
  id: string;
  jobId: string | null;
  workspaceId: string;
  action: string;
  risk: RiskClass;
  details: string | null;
  actionFingerprint: string;
  normalizedArgsJson: string;
  targetRef: string | null;
  nonce: string;
  discordMessageId: string | null;
  status: "pending" | "approved" | "denied" | "expired" | "superseded";
  requestedAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  timeoutAt: string;
}

export function createApprovalService(opts: {
  db: Database;
  config: Config;
  logger: Logger;
  metrics: MetricsRegistry;
  pairing: PairingService;
  workspace: WorkspaceService;        // adopt button 위임
  outbox: OutboxService;
  reply: ReplyRenderer;              // fire-and-forget UI method forwarding
  riskClassifier: RiskClassifier;
  protectedBranch: ProtectedBranchChecker;
  jobRuntime?: JobDispatcher;     // 필요시 cancel forward
}): ApprovalService;
```

### RiskClassifier

```typescript
export interface RiskRule {
  id: string;
  tool: string;             // "bash" | "edit" | "write" | "*" (모든 tool)
  /** args matcher. shell command 패턴, file path glob 등. */
  matches: (args: Record<string, unknown>) => boolean;
  /** matched 시 risk. */
  risk: RiskClass;
  /** sensitive description (사용자 표시용). */
  description: string;
}

export interface RiskClassifier {
  classify(opts: {
    tool: string;
    args: Record<string, unknown>;
    workspaceContext?: { branchName: string; baseBranch: string; isProtectedBranch: boolean };
  }): { risk: RiskClass; matchedRule: string | null; reason: string };
  
  /** parent의 직접 명령용. */
  classifyDirectAction(opts: {
    action: string;
    args: Record<string, unknown>;
    targetRef: string | null;
    isProtectedTarget: boolean;
  }): { risk: RiskClass; reason: string };
}

export const builtinRiskRules: readonly RiskRule[];

export function createRiskClassifier(opts: { rules?: readonly RiskRule[]; logger: Logger }): RiskClassifier;
```

### computeActionFingerprint

```typescript
export interface FingerprintInput {
  workspaceId: string;
  action: string;
  normalizedArgs: Record<string, unknown>;
  targetRef: string | null;
  risk: RiskClass;
}

export interface FingerprintResult {
  fingerprint: string;        // 64 char hex (sha256)
  normalizedJson: string;     // 그대로 DB에 저장
}

export function computeActionFingerprint(input: FingerprintInput): FingerprintResult;

export function normalizeArgsForFingerprint(args: Record<string, unknown>): Record<string, unknown>;
```

### Policy extension

```typescript
export interface PolicyExtensionConfig {
  /** child에 inject되는 작은 JSON config. file path가 환경변수로 전달. */
  protectedBranches: readonly string[];
  protectedBranchPolicy: "block" | "block_with_override";
  riskRules?: SerializedRiskRule[];   // 최종 설계 범위: reserved. 기본 구현은 built-in rule만 허용하고 non-empty config는 startup error.
}

/** child에 install되는 extension .js 파일의 소스 코드 (string). */
export const policyExtensionSource: string;

export function policyExtensionBuildOpts(config: Config): PolicyExtensionConfig;
```

## 3. 데이터 모델

### 3.1 approvals 테이블 (§02 §3.2)

본 spec이 INSERT/UPDATE/SELECT. 핵심:

- `action_fingerprint`로 같은 action의 재요청을 빠르게 lookup (idx_approvals_fingerprint).
- `nonce`로 button click idempotency 보장.
- `status` 전이: `pending → approved | denied | expired | superseded`.
- `expired`는 approval 자체의 timeout 상태다. job timeout은 계속 `jobs.status='timed_out'`를 사용한다. 두 status 용어를 섞지 않는다.

### 3.2 approval_grants 테이블 (§02 §3.2)

time-scoped 사전 허가. 같은 action을 일정 시간 안에 반복 호출하면 grant 적용.

### 3.3 Nonce 생성

```typescript
function generateNonce(): string {
  // 16 bytes → 32 hex chars. Discord customId 100 char limit 안.
  return randomBytes(16).toString("hex");
}
```

`approvals.nonce`는 replay 방지를 위해 UNIQUE가 필요하다. §02 storage schema에는 다음 인덱스가 포함되어야 한다. 없으면 다음 migration에서 추가한다.

```sql
CREATE UNIQUE INDEX idx_approvals_nonce ON approvals(nonce);
```

구현자는 `ApprovalRepo.insert()`에서 `SQLITE_CONSTRAINT_UNIQUE`를 `ApprovalDuplicateNonce`로 wrap한다. nonce 충돌은 극히 드물지만, 발생하면 새 nonce로 재시도하지 않고 invariant-level 로그를 남긴 뒤 새 approval 생성 전체를 재시도한다.

### 3.4 button customId 형식

```
approval:<approval_id>:<nonce>:<decision>
```

- `approval_id`: ULID, 26 chars.
- `nonce`: 32 hex chars.
- `decision`: "approve" | "deny" | "expand" (expand는 디테일 보기).

총 길이: `approval:` (9) + 26 + `:` + 32 + `:` + 7 = ~76 chars. Discord customId 한계 100.

다른 button 타입:
- `adopt:<adopt_id>:<nonce>:<decision>` — `decision`: "start" | "ignore". 실제 처리는 §05 WorkspaceService가 소유하고, ApprovalService는 router 역할만 한다.
- `external_change:<approval_id>:<nonce>:<decision>` — `decision`: "proceed" | "abort". 일반 approval row를 사용해 nonce/fingerprint/timeout 정책을 재사용한다.

## 4. 알고리즘

### 4.1 Risk classification

#### Builtin rules

```typescript
export const builtinRiskRules: readonly RiskRule[] = [
  // ── critical: 거의 항상 위험 ─────────────────────────────
  {
    id: "bash:rm-rf",
    tool: "bash",
    matches: (args) => {
      const cmd = typeof args.command === "string" ? args.command : "";
      return /\brm\s+(?:[-\w]*r[-\w]*\s+)+[-\w]*f|\brm\s+(?:[-\w]*f[-\w]*\s+)+[-\w]*r/.test(cmd);
    },
    risk: "critical",
    description: "Recursive force delete (rm -rf)",
  },
  {
    id: "bash:rm-system",
    tool: "bash",
    matches: (args) => {
      const cmd = typeof args.command === "string" ? args.command : "";
      return /\brm\b[^|;&]*\s\/(?:etc|usr|var|bin|sbin|boot|sys|proc|root|lib|lib64|opt|home)(?:\/|\s|$)/.test(cmd);
    },
    risk: "critical",
    description: "Delete in system directory",
  },
  {
    id: "bash:dd-disk",
    tool: "bash",
    matches: (args) => /\bdd\s+if=.+of=\/dev\//.test(String(args.command ?? "")),
    risk: "critical",
    description: "Raw disk write",
  },
  {
    id: "bash:fork-bomb",
    tool: "bash",
    matches: (args) => /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(String(args.command ?? "")),
    risk: "critical",
    description: "Fork bomb pattern",
  },
  
  // ── high: 위험하지만 정당한 use case 있음 ──────────────
  {
    id: "bash:git-push-force",
    tool: "bash",
    matches: (args) => /\bgit\s+push\s+(?:.*\s)?(?:-f|--force(?:-with-lease)?)\b/.test(String(args.command ?? "")),
    risk: "high",
    description: "git push --force",
  },
  {
    id: "bash:git-reset-hard",
    tool: "bash",
    matches: (args) => /\bgit\s+reset\s+(?:--hard|--mixed)\b/.test(String(args.command ?? "")),
    risk: "high",
    description: "git reset --hard",
  },
  {
    id: "bash:git-clean",
    tool: "bash",
    matches: (args) => /\bgit\s+clean\s+(?:.*\s)?-[fdxX]/.test(String(args.command ?? "")),
    risk: "high",
    description: "git clean -fdx",
  },
  {
    id: "bash:npm-publish",
    tool: "bash",
    matches: (args) => /\b(?:npm|pnpm|yarn|bun)\s+publish\b/.test(String(args.command ?? "")),
    risk: "high",
    description: "Package publish",
  },
  {
    id: "bash:curl-pipe-sh",
    tool: "bash",
    matches: (args) => /\b(?:curl|wget)\s+[^|]+\|\s*(?:sudo\s+)?(?:bash|sh|zsh)\b/.test(String(args.command ?? "")),
    risk: "high",
    description: "Pipe curl to shell",
  },
  {
    id: "bash:sudo",
    tool: "bash",
    matches: (args) => /^\s*sudo\b/.test(String(args.command ?? "")),
    risk: "high",
    description: "sudo invocation",
  },
  {
    id: "bash:chmod-recursive",
    tool: "bash",
    matches: (args) => /\bchmod\s+(?:.*\s)?-R\s+(?:777|0?777|a\+w)\b/.test(String(args.command ?? "")),
    risk: "high",
    description: "Broad recursive chmod",
  },
  
  // ── medium: 잠재 위험 ─────────────────────────────────
  {
    id: "write:env-file",
    tool: "write",
    matches: (args) => {
      const filePath = typeof args.path === "string" ? args.path : String(args.file ?? "");
      return /\.env(?:\.[\w-]+)?$|credentials|secret|token/i.test(filePath);
    },
    risk: "medium",
    description: "Write to env/secret file",
  },
  {
    id: "edit:env-file",
    tool: "edit",
    matches: (args) => /\.env(?:\.[\w-]+)?$|credentials|secret|token/i.test(String(args.path ?? args.file ?? "")),
    risk: "medium",
    description: "Edit env/secret file",
  },
  {
    id: "write:system-config",
    tool: "write",
    matches: (args) => {
      const p = String(args.path ?? args.file ?? "");
      return /^\/etc\/|^\/usr\/local\/etc\/|^C:\\Windows\\|^C:\\Program Files/i.test(p);
    },
    risk: "high",          // 시스템 config는 high.
    description: "Write to system config",
  },
  {
    id: "bash:database-drop",
    tool: "bash",
    matches: (args) => /\bdrop\s+(?:database|table|schema)\b/i.test(String(args.command ?? "")),
    risk: "high",
    description: "Database DROP",
  },
];
```

#### 분류 알고리즘

```typescript
export function createRiskClassifier(opts): RiskClassifier {
  const rules = opts.rules ?? builtinRiskRules;
  
  function maxRisk(a: RiskClass, b: RiskClass): RiskClass {
    const order: RiskClass[] = ["low", "medium", "high", "critical"];
    return order[Math.max(order.indexOf(a), order.indexOf(b))];
  }
  
  return {
    classify({ tool, args, workspaceContext }): { risk: RiskClass; matchedRule: string | null; reason: string } {
      let highest: RiskClass = "low";
      let matchedRule: string | null = null;
      let reason = "default";
      
      for (const rule of rules) {
        if (rule.tool !== "*" && rule.tool !== tool) continue;
        try {
          if (!rule.matches(args)) continue;
        } catch (err) {
          opts.logger.warn({ ruleId: rule.id, err }, "risk rule throw");
          continue;
        }
        if (order(rule.risk) > order(highest)) {
          highest = rule.risk;
          matchedRule = rule.id;
          reason = rule.description;
        }
      }
      
      // Protected branch context: high → critical 격상 (target이 protected이면).
      if (workspaceContext?.isProtectedBranch && highest !== "critical") {
        highest = "high";       // 최소 high.
        if (matchedRule === null) {
          matchedRule = "context:protected_branch_target";
          reason = "Operation targets protected branch";
        }
      }
      
      return { risk: highest, matchedRule, reason };
    },
    
    classifyDirectAction({ action, args, targetRef, isProtectedTarget }) {
      // parent 직접 명령은 더 보수적.
      const actionRiskMap: Record<string, RiskClass> = {
        "git.push": "medium",
        "git.force_push": "critical",
        "git.reset": "high",
        "git.branch_delete": "high",
        "git.commit": "low",
        "task.close": "low",
        "task.reset": "high",        // 데이터 손실 위험.
      };
      
      let risk = actionRiskMap[action] ?? "medium";
      let reason = `direct action: ${action}`;
      
      // protected target이면 격상.
      if (isProtectedTarget && (action === "git.push" || action === "git.reset" || action === "git.branch_delete")) {
        risk = "critical";
        reason = `direct action against protected branch: ${action}`;
      }
      if (isProtectedTarget && action === "git.force_push") {
        risk = "critical";
        reason = "force push to protected branch";
      }
      
      return { risk, reason };
    },
  };
}

function order(r: RiskClass): number {
  return { low: 0, medium: 1, high: 2, critical: 3 }[r];
}
```

### 4.2 Action fingerprint

설계서 §18.4.

```typescript
export function normalizeArgsForFingerprint(args: Record<string, unknown>): Record<string, unknown> {
  // 1) key 정렬.
  // 2) value 정규화:
  //    - whitespace 정규화 (multiple → single).
  //    - command string의 trailing/leading whitespace 제거.
  //    - 절대경로 → repo-relative (worktree path 기준). 본 spec은 호출자가 사전 처리.
  // 3) nested object도 재귀 정렬.
  
  function normalizeValue(v: unknown): unknown {
    if (v === null || v === undefined) return null;
    if (typeof v === "string") return v.trim().replace(/\s+/g, " ");
    if (typeof v === "number" || typeof v === "boolean") return v;
    if (Array.isArray(v)) return v.map(normalizeValue);
    if (typeof v === "object") {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(v).sort()) {
        sorted[key] = normalizeValue((v as any)[key]);
      }
      return sorted;
    }
    return String(v);
  }
  
  return normalizeValue(args) as Record<string, unknown>;
}

export function computeActionFingerprint(input: FingerprintInput): FingerprintResult {
  const normalized = normalizeArgsForFingerprint(input.normalizedArgs);
  const canonical = {
    workspaceId: input.workspaceId,
    action: input.action,
    args: normalized,
    targetRef: input.targetRef ?? null,
    risk: input.risk,
  };
  const json = JSON.stringify(canonical);
  const fingerprint = createHash("sha256").update(json).digest("hex");
  return { fingerprint, normalizedJson: json };
}
```

**Fingerprint 비교 시 TOCTOU 방어**:

approval 발신 시점에 계산한 fingerprint와 실행 직전 fingerprint를 다시 비교. 차이가 있으면 `approval_fingerprint_mismatch` event 적재 후 deny.

```typescript
async verifyFingerprintBeforeExecution(approvalId: string, currentArgs: Record<string, unknown>, currentTargetRef: string | null, currentRisk: RiskClass): Promise<boolean> {
  const a = this.approvals.getById(approvalId);
  if (!a || a.status !== "approved") return false;
  
  const recomputed = computeActionFingerprint({
    workspaceId: a.workspaceId,
    action: a.action,
    normalizedArgs: currentArgs,
    targetRef: currentTargetRef,
    risk: currentRisk,
  });
  
  if (recomputed.fingerprint !== a.actionFingerprint) {
    this.jobEvents.append(a.jobId ?? "?", "approval_fingerprint_mismatch", {
      approvalId,
      expected: a.actionFingerprint,
      actual: recomputed.fingerprint,
    });
    this.approvals.transitionToSuperseded(approvalId, "fingerprint_mismatch_at_execution");
    return false;
  }
  
  return true;
}
```

### 4.3 Approval gate 흐름

```typescript
async requireApprovalForDirectCommand(opts): Promise<ApprovalDecision> {
  // 0) 권한 검사: approval을 요구하는 직접 명령은 owner/contributor만 호출 가능.
  // approval 결정 자체는 owner만 가능하다. caller 권한 검증은 §10 command handler에서도 선행하지만,
  // service boundary에서도 한 번 더 검사한다.
  const authz = this.pairing.authorize(opts.requestedBy, this.lookupGuildForWorkspace(opts.workspaceId));
  if (!authz.authorized || (authz.role !== "owner" && authz.role !== "contributor")) {
    return { status: "denied", approvalId: "", decidedBy: "system:policy", decidedAt: new Date().toISOString(), reason: "permission_denied" };
  }

  // 1) Risk 분류.
  const isProtected = opts.targetRef ? this.protectedBranch.isProtected(opts.targetRef) : false;
  const { risk, reason } = this.riskClassifier.classifyDirectAction({
    action: opts.action,
    args: opts.normalizedArgs,
    targetRef: opts.targetRef,
    isProtectedTarget: isProtected,
  });
  
  // 2) low → 즉시 통과.
  // 단, NL parser가 riskRaised=true로 넘긴 직접 명령은 호출자가 action을 medium 이상으로 올려 전달해야 한다.
  if (risk === "low") {
    return {
      status: "approved",
      approvalId: "",          // pseudo
      decidedBy: "system:auto",
      decidedAt: new Date().toISOString(),
      reason: "low_risk_auto_approved",
    };
  }
  
  // 3) Protected branch + 정책이 block → 즉시 deny.
  if (isProtected) {
    const dec = this.protectedBranch.decide({ action: this.mapActionToProtected(opts.action), targetBranch: opts.targetRef! });
    if (dec.allowed === false) {
      return {
        status: "denied",
        approvalId: "",
        decidedBy: "system:policy",
        decidedAt: new Date().toISOString(),
        reason: "protected_branch_blocked",
      };
    }
    // dec.allowed === "approval_required" → 아래 정상 흐름.
  }
  
  // 4) Fingerprint.
  const fp = computeActionFingerprint({
    workspaceId: opts.workspaceId,
    action: opts.action,
    normalizedArgs: opts.normalizedArgs,
    targetRef: opts.targetRef,
    risk,
  });
  
  // 5) Time-scoped grant 확인.
  const grant = this.findApplicableGrant(opts.workspaceId, opts.action, fp.fingerprint, opts.targetRef);
  if (grant) {
    this.metrics.counter("approval.grant_applied_total", { action: opts.action }).inc();
    return {
      status: "approved",
      approvalId: "",
      decidedBy: `grant:${grant.id}`,
      decidedAt: new Date().toISOString(),
      reason: `grant: ${grant.scope}`,
    };
  }
  
  // 6) Existing pending duplicate?
  const existing = this.approvals.findPendingByFingerprint(opts.workspaceId, fp.fingerprint);
  if (existing) {
    // 기존 approval에 piggyback. 호출자는 같은 promise를 기다림.
    return this.waitForApprovalDecision(existing.id);
  }
  
  // 7) 신규 approval 생성.
  const approvalId = ulid();
  const nonce = generateNonce();
  const timeoutMs = this.deriveTimeout(risk);
  const requestedAt = new Date().toISOString();
  const timeoutAt = new Date(Date.now() + timeoutMs).toISOString();
  
  this.db.withAuditContext({ source: "system", actor: "system" }, () => {
    this.approvals.insert({
      id: approvalId,
      jobId: opts.jobId,
      workspaceId: opts.workspaceId,
      action: opts.action,
      risk,
      details: reason,
      actionFingerprint: fp.fingerprint,
      normalizedArgsJson: fp.normalizedJson,
      targetRef: opts.targetRef,
      nonce,
      status: "pending",
      requestedAt,
      timeoutAt,
    });
  });
  
  this.jobEvents.append(opts.jobId ?? "system", "approval_requested", {
    approvalId,
    risk,
    action: opts.action,
  });
  
  // 8) Outbox에 발신.
  this.outbox.enqueue({
    threadId: this.lookupThreadForWorkspace(opts.workspaceId),
    kind: "approval",
    refId: approvalId,
    payload: this.buildApprovalMessagePayload({ approvalId, action: opts.action, risk, reason, fingerprint: fp.fingerprint, nonce, targetRef: opts.targetRef, requestedBy: opts.requestedBy, timeoutAt }),
  });
  
  // 9) Decision 대기.
  return this.waitForApprovalDecision(approvalId);
}

private async waitForApprovalDecision(approvalId: string): Promise<ApprovalDecision> {
  // 이미 있는 promise 재사용.
  let p = this.pendingPromises.get(approvalId);
  if (p) return p;
  
  p = new Promise<ApprovalDecision>((resolve) => {
    const checkInterval = setInterval(() => {
      const a = this.approvals.getById(approvalId);
      if (!a) return;
      if (a.status !== "pending") {
        clearInterval(checkInterval);
        clearTimeout(timeoutHandle);
        this.pendingPromises.delete(approvalId);
        resolve({
          status: a.status,
          approvalId,
          decidedBy: a.decidedBy,
          decidedAt: a.decidedAt!,
          reason: a.status === "expired" ? "timeout" : undefined,
        });
      }
    }, 500);
    
    const timeoutMs = new Date(this.approvals.getById(approvalId)!.timeoutAt).getTime() - Date.now();
    const timeoutHandle = setTimeout(() => {
      this.approvals.transitionToExpired(approvalId);
      this.jobEvents.append(this.approvals.getById(approvalId)?.jobId ?? "system", "approval_expired", { approvalId });
      // checkInterval이 다음 tick에 감지하고 resolve.
    }, Math.max(0, timeoutMs));
  });
  
  this.pendingPromises.set(approvalId, p);
  return p;
}

// 구현 주의:
// - polling timer와 timeout timer는 반드시 resolve 시 clear한다.
// - process shutdown 시 pendingPromises를 모두 resolve({ status: "superseded", reason: "shutdown" }) 하거나
//   §14 recovery가 pending row를 재발신하게 둔다.
// - approval status 용어는 storage와 맞춰 `expired`를 사용한다.

private deriveTimeout(risk: RiskClass): number {
  const cfg = this.config.approval.timeouts;
  switch (risk) {
    case "low": return cfg.low ?? 0;
    case "medium": return cfg.medium ?? 30 * 60_000;       // 30분
    case "high": return cfg.high ?? 2 * 60 * 60_000;        // 2시간
    case "critical": return cfg.critical ?? 6 * 60 * 60_000; // 6시간
  }
}
```

폴링은 단순화. 실제 production에서는 EventEmitter 또는 SQLite triggered notify로 더 효율. 본 spec은 의도와 정확성 우선.

### 4.4 handleExtensionUiRequest

pi child의 `extension_ui_request` 처리:

```typescript
async handleExtensionUiRequest(opts): Promise<RpcExtensionUiResponse> {
  const req = opts.request;
  
  // 1) Method 분기.
  switch (req.method) {
    case "confirm":
      return this.handleConfirmDialog(opts);
    case "select":
      return this.handleSelectDialog(opts);
    case "input":
      return this.handleInputDialog(opts);
    case "notify":
    case "setStatus":
    case "setWidget":
    case "setTitle":
    case "set_editor_text":
      // fire-and-forget — reply renderer로 forward.
      // pi가 응답을 기대하지 않거나 단순 ack만 필요 (DCR-005).
      try {
        this.reply.handleUiFireAndForget(opts.jobId, req);
      } catch (err) {
        this.logger.warn({ err, method: req.method }, "ui fire-and-forget forward failed");
      }
      return { type: "extension_ui_response", id: req.id };
    case "editor":
      // editor 호출은 우리가 지원 안 함. 빈 응답.
      return { type: "extension_ui_response", id: req.id, value: "", error: { message: "editor not supported in pi-via-discord" } };
    default:
      this.logger.warn({ method: req.method, reqId: req.id }, "unknown ui method");
      return { type: "extension_ui_response", id: req.id, error: { message: `unknown method: ${req.method}` } };
  }
}

private async handleConfirmDialog(opts): Promise<RpcExtensionUiResponse> {
  const req = opts.request;

  // dialog approval 대기 동안 §07 JobRuntime은 jobs.status='waiting_approval'로 전이하고,
  // 응답을 child stdin에 돌려준 직후 이전 running 상태로 되돌린다.
  // 본 service는 status 전이를 직접 소유하지 않고 JobRuntime hook을 통해 요청한다.
  
  // 1) Pi child의 policy extension이 보낸 confirm.
  // payload에서 어떤 tool/action에 대한 confirm인지 추출.
  // 우리 policy extension이 payload에 metadata를 박는다 (§4.8).
  
  const meta = (req as any).meta as { tool?: string; action?: string; args?: any; targetRef?: string; risk?: RiskClass } | undefined;
  
  if (meta?.action && meta?.tool) {
    // approval gate를 거침.
    const decision = await this.requireApprovalForToolCall({
      jobId: opts.jobId,
      workspaceId: opts.workspaceId,
      tool: meta.tool,
      action: meta.action,
      normalizedArgs: meta.args ?? {},
      targetRef: meta.targetRef ?? null,
      requestedBy: opts.requestedBy,
      uiPrompt: { title: (req as any).title ?? "", message: (req as any).message ?? "" },
    });
    return {
      type: "extension_ui_response",
      id: req.id,
      value: decision.status === "approved",
    };
  }
  
  // 2) meta가 없음 — 일반 confirm. 사용자에게 보여주는 plain confirm.
  // 정책: parent의 직접 명령이 아니고 child가 임의 confirm 요청. 보수적으로 안내 후 사용자 결정.
  // 단순 yes/no 발신.
  const adhocDecision = await this.requestAdhocConfirm({
    jobId: opts.jobId,
    workspaceId: opts.workspaceId,
    title: (req as any).title ?? "",
    message: (req as any).message ?? "",
    requestedBy: opts.requestedBy,
  });
  
  return {
    type: "extension_ui_response",
    id: req.id,
    value: adhocDecision,
  };
}
```

`requireApprovalForToolCall`은 `requireApprovalForDirectCommand`과 비슷하지만 tool 컨텍스트.

### 4.5 Button interaction 처리

```typescript
async handleButtonInteraction(opts): Promise<{ ok: true; replyText: string } | { ok: false; replyText: string }> {
  const parsed = this.parseCustomId(opts.customId);
  if (!parsed) return { ok: false, replyText: "Invalid button." };
  
  if (parsed.kind === "approval") {
    return this.handleApprovalButton(parsed, opts);
  }
  if (parsed.kind === "adopt") {
    return this.handleAdoptButton(parsed, opts);
  }
  if (parsed.kind === "external_change") {
    return this.handleExternalChangeButton(parsed, opts);
  }
  return { ok: false, replyText: "Unknown button." };
}

private parseCustomId(customId: string): ParsedCustomId | null {
  if (customId.length > 100) return null;
  const parts = customId.split(":");
  if (parts[0] === "approval" && parts.length === 4) {
    return { kind: "approval", approvalId: parts[1], nonce: parts[2], decision: parts[3] as "approve" | "deny" | "expand" };
  }
  if (parts[0] === "adopt" && parts.length === 4) {
    return { kind: "adopt", adoptId: parts[1], nonce: parts[2], decision: parts[3] as "start" | "ignore" };
  }
  if (parts[0] === "external_change" && parts.length === 4) {
    return { kind: "external_change", approvalId: parts[1], nonce: parts[2], decision: parts[3] as "proceed" | "abort" };
  }
  return null;
}

private async handleApprovalButton(parsed: { approvalId: string; nonce: string; decision: string }, opts): Promise<{ ok: boolean; replyText: string }> {
  // 1) Approval lookup.
  const a = this.approvals.getById(parsed.approvalId);
  if (!a) {
    return { ok: false, replyText: "Approval not found." };
  }
  
  // 2) Nonce check.
  if (a.nonce !== parsed.nonce) {
    return { ok: false, replyText: "Button replay or stale (nonce mismatch)." };
  }
  
  // 3) Status check.
  if (a.status !== "pending") {
    return { ok: false, replyText: `Already ${a.status} at ${a.decidedAt ?? "earlier"}.` };
  }
  
  // 4) 권한 검사: owner만 approval 결정.
  const authz = this.pairing.authorize(opts.clickedBy, this.lookupGuildForWorkspace(a.workspaceId));
  if (!authz.authorized || authz.role !== "owner") {
    return { ok: false, replyText: "Only the owner can approve." };
  }
  
  // 5) Expand: just show details (별도 응답).
  if (parsed.decision === "expand") {
    return { ok: true, replyText: this.formatApprovalDetails(a) };
  }
  
  // 6) Approve / Deny.
  const newStatus = parsed.decision === "approve" ? "approved" : "denied";
  const decidedAt = new Date().toISOString();
  
  this.db.transaction(() => {
    this.db.withAuditContext({ source: "discord_command", actor: opts.clickedBy }, () => {
      this.approvals.transitionToDecision(parsed.approvalId, {
        status: newStatus,
        decidedBy: opts.clickedBy,
        decidedAt,
      });
    });
  })();
  
  this.jobEvents.append(a.jobId ?? "system", "approval_decided", {
    approvalId: parsed.approvalId,
    decision: newStatus as "approved" | "denied",
    decidedBy: opts.clickedBy,
    durationMs: new Date(decidedAt).getTime() - new Date(a.requestedAt).getTime(),
  });
  
  this.metrics.counter("approval.decided_total", { decision: newStatus }).inc();
  
  return {
    ok: true,
    replyText: newStatus === "approved" ? "Approved." : "Denied.",
  };
}
```

#### Discord interaction ack 시점

button click의 Discord interaction은 3초 안에 ack 필요. ack는 §10이 처리. 우리는 ack 받은 후 본 메서드 호출.

ack defer (`InteractionDeferReply`) 후 본 메서드 결과로 followUp 또는 editReply. 본 spec은 result text 반환만, defer/editReply는 §10.

### 4.6 Approval recovery

설계서 §18.6.

```typescript
async resumePendingApprovals(): Promise<{ resumed: number; superseded: number }> {
  const pending = this.approvals.findPending();
  let resumed = 0;
  let superseded = 0;
  
  for (const a of pending) {
    // 1) Job이 살아있는지.
    const job = a.jobId ? this.jobs.getById(a.jobId) : null;
    if (job && (job.status === "failed" || job.status === "cancelled" || job.status === "timed_out" || job.status === "success")) {
      this.approvals.transitionToSuperseded(a.id, "job_already_finalized");
      superseded += 1;
      continue;
    }
    
    // 2) timeout 이미 지났으면.
    if (new Date(a.timeoutAt).getTime() < Date.now()) {
      this.approvals.transitionToExpired(a.id);
      this.jobEvents.append(a.jobId ?? "system", "approval_expired", { approvalId: a.id });
      superseded += 1;
      continue;
    }
    
    // 3) 그 외 — outbox에 재발신 큐잉.
    this.outbox.enqueue({
      threadId: this.lookupThreadForWorkspace(a.workspaceId),
      kind: "approval",
      refId: a.id,
      payload: this.buildApprovalMessagePayload({
        approvalId: a.id,
        action: a.action,
        risk: a.risk,
        reason: a.details ?? "",
        fingerprint: a.actionFingerprint,
        nonce: a.nonce,
        targetRef: a.targetRef,
        requestedBy: "previous-session",
        timeoutAt: a.timeoutAt,
        isResume: true,
      }),
    });
    resumed += 1;
  }
  
  return { resumed, superseded };
}
```

이 메서드는 §14 recovery의 `restore_pending_approvals` stage에서 호출. nonce는 그대로 유지 — 사용자가 새 button에서 클릭하면 기존 approval의 nonce와 일치.

### 4.7 Time-scoped grant

설계서 §18.7.

```typescript
grantTimeScoped(opts): ApprovalGrant {
  const id = ulid();
  const grantedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + opts.durationMs).toISOString();
  
  this.db.withAuditContext({ source: "discord_command", actor: opts.grantedBy }, () => {
    this.approvalGrants.insert({
      id,
      workspaceId: opts.workspaceId,
      action: opts.action,
      scope: opts.scope,
      actionFingerprint: opts.actionFingerprint ?? null,
      targetRef: opts.targetRef ?? null,
      grantedBy: opts.grantedBy,
      grantedAt,
      expiresAt,
    });
  });
  
  return this.approvalGrants.getById(id)!;
}

private findApplicableGrant(workspaceId: string, action: string, fingerprint: string, targetRef: string | null): ApprovalGrant | null {
  const grants = this.approvalGrants.findActiveByWorkspaceAndAction(workspaceId, action);
  for (const g of grants) {
    if (new Date(g.expiresAt).getTime() < Date.now()) continue;
    if (g.revokedAt) continue;
    
    switch (g.scope) {
      case "action_only":
        return g;
      case "exact_args":
        if (g.actionFingerprint === fingerprint) return g;
        break;
      case "target_ref":
        if (g.targetRef === targetRef) return g;
        break;
    }
  }
  return null;
}
```

grant 명령은 `/approval grant <action> <scope> <duration>` slash command (§10).

### 4.8 Policy extension 코드

`packages/approval/src/policy-extension.ts`가 만들고, build 결과 `.js` 파일을 child에 inject.

```typescript
// packages/approval/src/policy-extension.source.ts
// 이 파일이 build되어 .js로 변환된 후 child에 inject된다.
// child에서 jiti 또는 tsx로 직접 .ts 로드도 가능하지만, .js로 미리 build하는 게 단순.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default async function piDiscordPolicy(pi: ExtensionAPI) {
  // 1) Config 읽기 (env 또는 별도 file).
  const protectedBranchesJson = process.env.PI_VIA_DISCORD_PROTECTED_BRANCHES ?? "[]";
  const protectedBranches: string[] = JSON.parse(protectedBranchesJson);
  const workspaceId = process.env.PI_VIA_DISCORD_WORKSPACE_ID ?? "";
  const jobId = process.env.PI_VIA_DISCORD_JOB_ID ?? "";
  
  // 2) Risk rule (BUILTIN — 단순화, 정교한 분류는 parent가).
  // 본 extension은 *명백한 위험*만 가로채고 나머지는 parent에 위임.
  
  pi.on("tool_call", async (event, ctx) => {
    const { toolName, input } = event;
    
    // 3) 위험 패턴 매칭.
    const riskInfo = classifyToolCall(toolName, input, { protectedBranches });
    if (riskInfo.risk === "low") return undefined;        // 통과.
    
    // 4) parent에 confirm 요청 (RPC mode에서 extension_ui_request로 변환됨).
    const title = `Approval required (${riskInfo.risk})`;
    const message = formatRiskMessage(toolName, input, riskInfo);
    
    // ctx.ui.confirm은 RPC mode에서 자동으로 extension_ui_request stdout emit.
    // pi-via-discord parent의 §08 handleExtensionUiRequest가 받음.
    // 핵심: meta 객체를 통해 parent가 어떤 tool/risk인지 알 수 있게.
    const approved = await (ctx.ui as any).confirm({
      title,
      message,
      meta: {
        tool: toolName,
        action: `tool.${toolName}.${riskInfo.matchedRule ?? "unknown"}`,
        args: input,
        targetRef: extractTargetRef(toolName, input),
        risk: riskInfo.risk,
        workspaceId,
        jobId,
      },
    });
    
    if (!approved) {
      return { block: true, reason: `Blocked by pi-via-discord policy: ${riskInfo.reason}` };
    }
    
    return undefined;
  });
}

function classifyToolCall(tool: string, input: any, opts: { protectedBranches: string[] }): { risk: "low" | "medium" | "high" | "critical"; matchedRule: string | null; reason: string } {
  // bash + rm -rf
  if (tool === "bash" && typeof input?.command === "string") {
    const cmd = input.command as string;
    if (/\brm\s+(?:[-\w]*r[-\w]*\s+)+[-\w]*f|\brm\s+(?:[-\w]*f[-\w]*\s+)+[-\w]*r/.test(cmd)) {
      return { risk: "critical", matchedRule: "rm-rf", reason: "Recursive force delete" };
    }
    if (/\bgit\s+push\s+(?:.*\s)?(?:-f|--force(?:-with-lease)?)\b/.test(cmd)) {
      const isProtected = opts.protectedBranches.some((p) => cmd.includes(p));
      return { risk: isProtected ? "critical" : "high", matchedRule: "git-push-force", reason: "git push --force" };
    }
    if (/\bgit\s+push\b/.test(cmd)) {
      const isProtected = opts.protectedBranches.some((p) => cmd.includes(p));
      if (isProtected) return { risk: "high", matchedRule: "git-push-protected", reason: "git push to protected branch" };
    }
    if (/\bsudo\b/.test(cmd) || /\bnpm\s+publish\b|\byarn\s+publish\b/.test(cmd)) {
      return { risk: "high", matchedRule: "elevated-or-publish", reason: "Elevated command" };
    }
  }
  
  // edit/write to env-like files
  if ((tool === "edit" || tool === "write") && typeof input?.path === "string") {
    if (/\.env(?:\.[\w-]+)?$|credentials|secret|token/i.test(input.path)) {
      return { risk: "medium", matchedRule: "env-file", reason: "Edit secret-like file" };
    }
  }
  
  return { risk: "low", matchedRule: null, reason: "default" };
}

function extractTargetRef(tool: string, input: any): string | null {
  if (tool === "bash" && typeof input?.command === "string") {
    const m = /\bgit\s+(?:push|reset|branch\s+-D?)\s+(?:--\S+\s+)*(\S+)/.exec(input.command);
    if (m && m[1]) return m[1];
  }
  if (tool === "write" || tool === "edit") {
    return typeof input?.path === "string" ? input.path : null;
  }
  return null;
}

function formatRiskMessage(tool: string, input: any, riskInfo: any): string {
  const preview = JSON.stringify(input).slice(0, 200);
  return `Tool: ${tool}\nRisk: ${riskInfo.risk}\nReason: ${riskInfo.reason}\nInput: ${preview}`;
}
```

**중요**: 위 코드는 child에서 *단순화된 정책*만 적용. 정교한 분류와 fingerprint 계산은 parent의 `RiskClassifier` + `ApprovalService`가 담당. child의 extension은 "이 tool call을 parent에 보여줄지 말지" 게이트 역할.

### 4.9 Enforcement boundary 3-path

설계서 §18.11.

| Path | Mechanism | Coverage |
|---|---|---|
| 1: pi tool hook | policy extension의 `tool_call` block | pi의 native tools (bash, edit, write, etc.) |
| 2: bash command-content inspection | policy extension이 bash args.command를 RiskClassifier에 전달 | bash 안의 dangerous subcommand |
| 3: fail-closed boundary | policy extension verify 실패 시 startup/job 중단 | path 1/2가 보장되지 않을 때 |

#### Path 1 — 위에서 다룸.

#### Path 2 — Bash command-content inspection

Bash wrapper를 별도 executable로 두지 않는다. Path 2는 Path 1 policy extension 내부의 bash-tool argument inspection으로 통합한다.

- `tool_call.name === "bash"`이면 `args.command` 문자열을 `RiskClassifier.classify({ action: "bash", args })`에 전달한다.
- Command string 안의 high/critical pattern은 bash tool 호출 자체를 parent approval gate로 올린다.
- Parent approval은 fingerprint에 `action="bash"`, normalized command string, workspace id, target ref를 포함한다.
- Policy extension load verification이 실패하면 degraded 운영하지 않고 startup fail-closed한다.

#### Path 3 — Fail-closed boundary

policy extension이 어떤 이유로 안 들어간 경우 (예: 사용자가 `--no-extensions`를 우리 의지 외로 활성화, 또는 pi 본체 버그). 우리는:

- 시작 시 extension이 정상 load 됐는지 verify한다.
- verify 실패 → `PolicyExtensionUnavailable`로 parent startup을 중단한다.
- 이미 실행 중인 job에서 marker verify가 실패하면 해당 job은 `failed`로 종료하고 workspace는 `quarantined`로 표시한다.

```typescript
// policy extension 안에
pi.on("session_start", () => {
  // 부모에게 "loaded" signal. extension_ui_request의 setStatus나 별도 frame.
  pi.appendEntry({ type: "marker", subtype: "policy_loaded", workspaceId, jobId });
});
```

parent는 첫 spawn 후 `policyMarkerTimeoutMs=5000` 안에 marker가 안 보이면 fail-closed한다.

Policy load marker transport는 startup probe로 확정한다. Parent는 first-run probe에서 `appendEntry` marker를 먼저 시도한다. 2초 안에 parent RPC stream에서 `policy_loaded` marker가 관측되면 `policyMarkerTransport='appendEntry'`로 settings에 저장한다. 실패하면 `ctx.ui.notify({ kind: "policy_loaded" })` transport를 probe한다. 이것도 2초 안에 관측되지 않으면 parent startup은 fail-closed한다. Runtime job은 settings에 저장된 transport만 사용하며 job마다 fallback을 재선택하지 않는다.

```typescript
// JobRunner 안에
private setupPolicyLoadVerify(active: ActiveJob, client: PiRpcClient): void {
  let loaded = false;
  const timer = setTimeout(() => {
    if (!loaded) {
      this.metrics.counter("policy.fail_closed_total", { reason: "extension_not_loaded" }).inc();
      this.logger.error({ jobId: active.jobId }, "policy extension marker not received");
      this.failJobPolicyUnavailable(active, new PolicyExtensionUnavailable("extension_not_loaded"));
    }
  }, this.config.policy.policyMarkerTimeoutMs ?? 5000);
  
  const handler = (event: any) => {
    if (event.type === "session_start" || event.type === "entry_added") {
      // appendEntry로 marker 전송 — entry_added 또는 다른 event로 노출됨.
      if (event.entry?.subtype === "policy_loaded") {
        loaded = true;
        clearTimeout(timer);
        client.off("event", handler);
      }
    }
  };
  client.on("event", handler);
}
```

### 4.10 Reminder

설계서 §18.8.

```typescript
async sendReminders(): Promise<{ sent: number; expired: number }> {
  const pending = this.approvals.findPending();
  const now = Date.now();
  let sent = 0;
  let expired = 0;
  
  for (const a of pending) {
    if (new Date(a.timeoutAt).getTime() < now) {
      this.approvals.transitionToExpired(a.id);
      expired += 1;
      continue;
    }
    
    const elapsed = now - new Date(a.requestedAt).getTime();
    const intervals = this.config.approval.reminderIntervalsMs ?? [60 * 60_000, 6 * 60 * 60_000];  // 1h, 6h
    
    for (const interval of intervals) {
      // 정확히 interval 이상 지났고, 이전에 같은 interval reminder를 보내지 않았는지 검사.
      // 단순화: 최근 reminder timestamp를 approval row의 별도 컬럼 또는 outbox.kind='reminder' refId 검사.
      const lastReminder = this.outbox.findLastReminder(a.id);
      if (!lastReminder || (now - new Date(lastReminder.sentAt!).getTime() >= interval)) {
        // 발신.
        if (elapsed >= interval) {
          this.outbox.enqueue({
            threadId: this.lookupThreadForWorkspace(a.workspaceId),
            kind: "reminder",
            refId: a.id,
            payload: {
              templateId: "approval.reminder",
              args: {
                approvalId: a.id,
                elapsedMin: Math.floor(elapsed / 60_000),
                action: a.action,
              },
            },
          });
          sent += 1;
          break;            // 한 approval당 한 reminder.
        }
      }
    }
  }
  
  return { sent, expired };
}
```

호출 빈도: 5분마다 (config). §10 또는 별도 worker에서 setInterval.

### 4.11 Parent의 직접 명령 강한 enforcement

설계서 §18.11의 핵심 invariant: parent의 slash command (`/git push`, `/git force-push` 등)는 path 1, 2, 3을 거치지 않고 **직접 enforcement**.

```typescript
// §10의 slash command handler 안에서 호출.
async function handleGitPush(interaction) {
  const workspace = workspaceForChannel(interaction.channelId);
  if (!workspace) return interaction.reply("Not a workspace thread.");
  
  const targetBranch = interaction.options.getString("branch") ?? workspace.branchName;
  
  // ApprovalService의 requireApprovalForDirectCommand 호출.
  // 본 메서드는 immediate 결정 (low일 때) 또는 button UI 대기.
  const decision = await approval.requireApprovalForDirectCommand({
    workspaceId: workspace.id,
    jobId: null,            // standalone
    action: "git.push",
    normalizedArgs: { branch: targetBranch },
    targetRef: targetBranch,
    requestedBy: interaction.user.id,
  });
  
  if (decision.status === "denied") {
    await interaction.editReply("Denied.");
    return;
  }
  if (decision.status === "approved") {
    // 실행.
    await execGitPush({ ... });
    await interaction.editReply("Pushed.");
  }
  if (decision.status === "expired") {
    await interaction.editReply("Timed out.");
  }
}
```

이 path는 우회 불가 — child를 거치지 않으므로 path 1, 2, 3과 무관. enforcement는 100% boundary.

### 4.12 Storage / runtime compatibility notes

- Approval terminal status는 `approved | denied | expired | superseded`다. `timed_out`는 job runtime 전용 terminal status다.
- Job terminal status는 §02/§07 기준 `success | failed | cancelled | timed_out`다. 과거 `succeeded` 표현을 쓰지 않는다.
- `approval_grants.scope='action_only'`는 `low`/`medium` risk에만 허용한다. `high` risk에는 `target_ref` 또는 `exact_args`만 허용하고, `critical` risk에는 `exact_args`만 허용한다.
- `requireApprovalForDirectCommand()`가 pseudo approvalId `""`를 반환하는 경우는 DB row가 없는 system decision이다. 호출자는 이를 DB lookup에 사용하면 안 된다.

## 5. 외부 의존성

- `@pi-via-discord/storage` — ApprovalRepo, ApprovalGrantRepo, OutboxRepo, AuditContext.
- `@pi-via-discord/git` — ProtectedBranchChecker.
- `@pi-via-discord/observability` — Logger, MetricsRegistry.
- 내부: PairingService (§03), JobDispatcher (§07), OutboxService.
- npm: `node:crypto` (sha256, randomBytes), `ulid`.

## 6. 에러 처리

```typescript
export class ApprovalError extends BaseError {}
export class ApprovalExpired extends ApprovalError {}
export class ApprovalDuplicateNonce extends ApprovalError {}
export class ApprovalFingerprintMismatch extends ApprovalError {}
export class ApprovalDeniedByPolicy extends ApprovalError {}
```

정책:

- timeout → ApprovalDecision { status: "expired" } 반환. throw 안 함.
- nonce 중복 클릭 → button reply "Already decided." 반환. row update 안 함.
- fingerprint mismatch → 자동 superseded + log. 호출자는 새 approval 시작.

## 7. 동시성 정책

- 같은 approval에 대해 button을 동시에 두 번 클릭: nonce + status='pending' 검사로 첫 클릭만 성공.
- 같은 workspace의 같은 fingerprint approval 동시 요청: 두 번째 호출은 첫 approval의 promise에 piggyback.
- approval polling은 `setInterval` 500ms로 고정한다. EventEmitter 최적화는 이 최종 설계에 포함하지 않는다.
- `extension_ui_request`는 RPC 단일 stream이라 child별 직렬 도착. parent는 concurrent 처리 가능 (서로 다른 child / workspace).

## 8. 테스트 전략

### Unit

- `classifyToolCall`의 각 risk rule (positive / negative fixture).
- `normalizeArgsForFingerprint`의 정렬, whitespace 정규화.
- 같은 args를 다른 순서로 → 같은 fingerprint.
- `findApplicableGrant`의 3가지 scope.
- nonce 충돌 시 UNIQUE index violation 처리.
- button customId parsing.

### Integration

- temp DB + fake outbox로 end-to-end approval 흐름.
- 동일 fingerprint 두 번 요청 → 두 번째는 첫 promise 대기.
- timeout 도달 → status='expired' 자동 전이 + jobEvent.
- recovery: pending 100개에 대해 outbox 재발신 + dead job superseded.
- grant 적용: exact_args / target_ref / action_only.

### Policy extension 테스트

- `test/fixtures/fake-pi.mjs`가 policy extension load 시뮬레이션.
- bash + rm -rf 호출 → extension_ui_request emit → parent가 응답.
- approve → tool 실행, deny → block.

## 9. 구현 자유 영역 / 설계 변경 필수 영역

### 구현 자유

- builtin risk rule의 추가. 기존 critical/high rule은 제거·완화하지 않는다.
- approval row의 nullable metadata JSON 필드 내부 key 추가. Schema 컬럼 추가는 설계 변경 필수다.
- formatApprovalDetails의 문장. Fingerprint, risk, target, timeout, requestedBy 표시는 제거하지 않는다.

### 설계 변경 필수

- builtin critical rule 제거 또는 격하 (rm-rf, dd, fork-bomb 등).
- protected branch 격상 정책 제거.
- fingerprint 알고리즘 변경 (sha256 → 다른 해시).
- normalizeArgsForFingerprint의 정규화 정책 약화 (TOCTOU 위험).
- nonce 검사 우회.
- button customId 패턴 변경 (기존 pending row와 호환 깨짐).
- grant scope 의미 변경.
- enforcement boundary path 3가지 중 하나라도 우회.
- parent의 직접 명령에서 approval skip 조건 신설.
- `editor` UI 메서드 지원 추가 (현재 미지원).

## 10. 설계서 cross-ref

- 설계서 §18.1 (Risk class): §4.1.
- 설계서 §18.2 (Approval UI): §4.3, §4.5.
- 설계서 §18.3 (Built-in approval table): §4.1 builtinRiskRules.
- 설계서 §18.4 (Action fingerprint): §4.2.
- 설계서 §18.5 (Approval timeout): §4.3 deriveTimeout.
- 설계서 §18.6 (Approval recovery): §4.6.
- 설계서 §18.7 (Time-scoped): §4.7.
- 설계서 §18.8 (Reminder): §4.10.
- 설계서 §18.9 (Approval invariant): §4.5 nonce + fingerprint TOCTOU.
- 설계서 §18.10 (Protected branch): §4.3 + ProtectedBranchChecker §11.
- 설계서 §18.11 (Enforcement boundary 3-path): §4.9.

## 11. 변경 영향

- RiskRule 변경: 사용자 가이드 + fail-closed 안내.
- Fingerprint 알고리즘 변경: 기존 pending row 호환 깨짐 — migration 필요.
- Policy extension 변경: pi 버전 호환성 + child build 변경.
- Enforcement boundary 변경: 설계서 §18.11 + sec 가이드 갱신.
- Approval timeout 변경: 사용자 가이드.
