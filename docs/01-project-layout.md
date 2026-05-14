# 01 — Project Layout

이 문서는 monorepo 구조와 모든 build/lint/test/dev tooling을 박는다. 이 문서를 따라 빈 repo에서 시작하면 시니어 엔지니어가 30분 안에 `npm install && npm run build && npm test`까지 갈 수 있다.

## 1. 책임 범위

이 문서는 다음을 한다.

- monorepo 디렉토리 구조와 각 패키지의 책임 정의.
- root와 각 패키지의 `package.json` template 제공.
- TypeScript / Biome / vitest / tsup 설정 파일 내용.
- npm script 표준 (build / test / dev / check).
- bin entry 정의와 install 동작.
- `.gitignore`, `.npmrc`, `.editorconfig` 등 부수 파일.
- 개발 셋업 절차.

이 문서는 다음을 하지 않는다.

- 각 패키지의 내부 코드 명세 (해당 spec 문서들의 책임).
- 배포(release) 절차나 CI 정의 (별도 문서로 분리할 영역).

## 2. 디렉토리 구조

```
pi-via-discord/
├─ package.json                         # root, workspaces 정의
├─ package-lock.json
├─ tsconfig.base.json                   # 공통 tsconfig
├─ tsconfig.json                        # 최상위 빌드 entry (projects 참조)
├─ biome.json                           # lint + format
├─ vitest.config.ts                     # 공통 vitest config
├─ .gitignore
├─ .gitattributes                       # CRLF/LF 통일
├─ .npmrc
├─ .editorconfig
├─ .nvmrc                               # 20.18.0
├─ AGENTS.md                            # pi context for agents
├─ README.md
├─ CONTRIBUTING.md
├─ LICENSE                              # MIT
│
├─ packages/
│  ├─ cli/                              # @pi-via-discord/cli — bin entry
│  ├─ core/                             # @pi-via-discord/core — orchestrator, lane router
│  ├─ storage/                          # @pi-via-discord/storage — sqlite, repositories
│  ├─ discord/                          # @pi-via-discord/discord — bot, gateway, renderer
│  ├─ git/                              # @pi-via-discord/git — worktree, hooks
│  ├─ pi-runner/                        # @pi-via-discord/pi-runner — child pi spawn, RPC
│  ├─ approval/                         # @pi-via-discord/approval — fingerprint, gate
│  ├─ platform/                         # @pi-via-discord/platform — PlatformAdapter
│  ├─ redaction/                        # @pi-via-discord/redaction — stream redactor
│  ├─ observability/                    # @pi-via-discord/observability — pino, metrics
│  ├─ config/                           # @pi-via-discord/config — zod schemas, loader
│  ├─ types/                            # @pi-via-discord/types — shared types only
│  └─ test-utils/                       # @pi-via-discord/test-utils (private, devDep)
│
├─ docs/
│  ├─ implementation/                   # 이 spec 묶음 (00 ~ 15, 99)
│  ├─ architecture.md                   # 설계서 (final_v2)
│  ├─ pairing.md
│  ├─ security.md
│  ├─ windows.md
│  ├─ recovery.md
│  └─ mcp-integration-notes.md          # 현재 범위 밖 연동 메모, 런타임 의존 없음
│
└─ scripts/
   ├─ dev.sh                            # `npm run dev`의 POSIX 진입
   ├─ dev.ps1                           # Windows PowerShell dev 진입
   ├─ ci-check.sh
   ├─ chmod-bin.mjs                     # POSIX bin 실행권한 보정, Windows no-op
   ├─ release.sh                        # release packaging automation
   └─ smoke-test/                       # E2E smoke 테스트 (Discord 없이 가능한 부분)
```

각 패키지의 내부 구조 표준:

```
packages/<name>/
├─ package.json
├─ tsconfig.json
├─ tsconfig.build.json                  # tsup용 (typecheck-only가 아닌)
├─ src/
│  ├─ index.ts                          # public API barrel
│  └─ ...                               # 패키지별 spec이 정의
├─ test/
│  ├─ unit/
│  └─ integration/
└─ README.md                            # 패키지 한 줄 요약 + 사용법
```

## 3. 패키지 의존 그래프

```
                              cli
                               │
                ┌──────────────┼──────────────┐
                ▼              ▼              ▼
              core          discord       observability
                │
        ┌───────┼───────┬────────┬────────┬─────────┬─────────┐
        ▼       ▼       ▼        ▼        ▼         ▼         ▼
      storage approval pi-runner git    redaction  config   types
                │       │        │
                ▼       ▼        ▼
              platform platform platform
                │       │        │
                ▼       ▼        ▼
              types   types    types
```

규칙:

- `types`는 가장 leaf — runtime code 없음. 모든 패키지가 import 가능.
- `platform`은 runtime 의존성이 없는 어댑터 계층.
- 패키지간 순환 금지. ESLint/Biome로 강제 안 되므로 PR 리뷰에서 검증.
- `core`만 다른 모든 도메인 패키지를 호출. 다른 패키지는 horizontal 의존 최소.

## 4. Root package.json

```json
{
  "name": "pi-via-discord",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "license": "MIT",
  "engines": {
    "node": ">=20.18.0",
    "npm": ">=10.0.0"
  },
  "workspaces": [
    "packages/*"
  ],
  "scripts": {
    "build": "npm run build:types && npm run build:foundation && npm run build:domain && npm run build:runtime && npm run build:cli",
    "build:types": "npm run build -w @pi-via-discord/types",
    "build:foundation": "npm run build -w @pi-via-discord/platform && npm run build -w @pi-via-discord/config && npm run build -w @pi-via-discord/redaction && npm run build -w @pi-via-discord/observability",
    "build:domain": "npm run build -w @pi-via-discord/storage && npm run build -w @pi-via-discord/git && npm run build -w @pi-via-discord/approval",
    "build:runtime": "npm run build -w @pi-via-discord/pi-runner && npm run build -w @pi-via-discord/discord && npm run build -w @pi-via-discord/core",
    "build:cli": "npm run build -w @pi-via-discord/cli",
    "test": "vitest run",
    "test:watch": "vitest",
    "test:coverage": "vitest run --coverage",
    "lint": "biome lint .",
    "lint:fix": "biome lint --write .",
    "format": "biome format --write .",
    "check": "biome check .",
    "check:fix": "biome check --write .",
    "typecheck": "tsc --build",
    "typecheck:clean": "tsc --build --clean",
    "dev": "bash scripts/dev.sh",
    "ci": "bash scripts/ci-check.sh",
    "clean": "tsc --build --clean && rm -rf packages/*/dist packages/*/.turbo packages/*/coverage"
  },
  "devDependencies": {
    "@biomejs/biome": "^1.9.4",
    "@types/node": "^20.17.0",
    "@vitest/coverage-v8": "^2.1.8",
    "tsup": "^8.3.5",
    "tsx": "^4.19.2",
    "typescript": "^5.6.3",
    "vitest": "^2.1.8"
  }
}
```

`npm run build --workspaces`는 dependency 순서 보장을 명확히 제공하지 않으므로 root script는 의존 그래프 순서대로 단계화한다. 여러 workspace를 한 번에 넘기는 `npm run build -w a -w b` 형식은 npm 버전별 순서 해석이 애매할 수 있으므로, 순서가 중요한 곳은 `&&`로 명시한다.

빌드 순서 원칙:

```txt
types → foundation(platform/config/redaction/observability) → domain(storage/git/approval) → runtime(pi-runner/discord/core) → cli
```

빌드는 root에서 `pnpm -r --sort run build`로 실행한다. TypeScript project references가 의존 순서를 보장한다. 다음은 설계 변경 필수다.

- `types`가 runtime dependency를 갖게 만드는 변경.
- `core`를 leaf package에서 import하게 만드는 변경.
- 순환 의존을 만드는 변경.
- package graph와 root build script가 불일치하는 변경.

## 5. Package package.json template

각 패키지는 다음 template을 따른다. `@pi-via-discord/storage`를 예로:

```json
{
  "name": "@pi-via-discord/storage",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "license": "MIT",
  "main": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "import": "./dist/index.js"
    }
  },
  "files": ["dist", "migrations"],
  "scripts": {
    "build": "tsup src/index.ts --format esm --dts --clean --tsconfig tsconfig.build.json",
    "dev": "tsup src/index.ts --format esm --dts --watch --tsconfig tsconfig.build.json",
    "test": "vitest run",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": {
    "@pi-via-discord/types": "*",
    "@pi-via-discord/platform": "*",
    "@pi-via-discord/observability": "*",
    "better-sqlite3": "^11.5.0",
    "proper-lockfile": "^4.1.2",
    "ulid": "^2.3.0",
    "zod": "^3.23.8"
  },
  "devDependencies": {
    "@pi-via-discord/test-utils": "*",
    "@types/better-sqlite3": "^7.6.12",
    "@types/proper-lockfile": "^4.1.4"
  }
}
```

워크스페이스 내부 의존성은 `"*"` 또는 `"workspace:*"` 표기. npm workspaces는 `"*"`를 지원하며 자동으로 workspace 내 패키지로 연결 (단, npm install 시 `--install-strategy=hoisted` 또는 기본 동작).

### bin 패키지 (`@pi-via-discord/cli`) 추가 필드

```json
{
  "name": "@pi-via-discord/cli",
  "bin": {
    "pi-via-discord": "./dist/bin/pi-via-discord.js"
  },
  "files": ["dist"],
  "scripts": {
    "build": "tsup src/bin/pi-via-discord.ts --format esm --dts --clean --tsconfig tsconfig.build.json && node ../../scripts/chmod-bin.mjs dist/bin/pi-via-discord.js"
  }
}
```

bin 파일 첫 줄은 shebang:
```typescript
#!/usr/bin/env node
import { main } from "../main.js";
main(process.argv.slice(2));
```

Windows에서는 npm이 `pi-via-discord.cmd` shim을 자동 생성한다. shebang은 무시되고 cmd가 node 호출한다. POSIX 실행권한 부여는 `chmod`를 직접 npm script에 박지 않고 `scripts/chmod-bin.mjs`로 처리한다. 이 스크립트는 Windows에서는 no-op, POSIX에서는 `chmod 755`를 수행한다.

## 6. tsconfig.base.json

```json
{
  "$schema": "https://json.schemastore.org/tsconfig",
  "compilerOptions": {
    "target": "ES2022",
    "module": "Node16",
    "moduleResolution": "Node16",
    "lib": ["ES2022"],
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "noImplicitOverride": true,
    "noFallthroughCasesInSwitch": true,
    "noUnusedLocals": false,
    "noUnusedParameters": false,
    "isolatedModules": true,
    "esModuleInterop": true,
    "forceConsistentCasingInFileNames": true,
    "skipLibCheck": true,
    "resolveJsonModule": true,
    "verbatimModuleSyntax": true,
    "declaration": true,
    "declarationMap": true,
    "sourceMap": true,
    "incremental": true,
    "composite": true,
    "tsBuildInfoFile": "./dist/.tsbuildinfo"
  },
  "exclude": ["node_modules", "dist", "coverage", "test"]
}
```

각 패키지의 `tsconfig.json` template:

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "outDir": "./dist",
    "rootDir": "./src"
  },
  "include": ["src/**/*.ts"],
  "references": [
    { "path": "../types" }
  ]
}
```

각 패키지는 실제 workspace dependency만 `references`에 추가한다. 위 template의 `../types`도 실제로 type import가 없는 package라면 제거 가능하다. `platform`, `storage`, `observability` 같은 참조를 cargo-cult로 모든 package에 복사하지 않는다.

각 패키지의 `tsconfig.build.json` (tsup용, `composite: false`로 build 시간 단축):

```json
{
  "extends": "./tsconfig.json",
  "compilerOptions": {
    "composite": false,
    "incremental": false,
    "declaration": true,
    "declarationMap": false,
    "sourceMap": false
  }
}
```

루트 `tsconfig.json` (project references entry, typecheck용):

```json
{
  "files": [],
  "references": [
    { "path": "packages/types" },
    { "path": "packages/platform" },
    { "path": "packages/config" },
    { "path": "packages/redaction" },
    { "path": "packages/observability" },
    { "path": "packages/storage" },
    { "path": "packages/git" },
    { "path": "packages/pi-runner" },
    { "path": "packages/approval" },
    { "path": "packages/discord" },
    { "path": "packages/core" },
    { "path": "packages/cli" }
  ]
}
```

`npm run typecheck`은 `tsc --build`로 project references 따라 incremental.

## 7. biome.json

```json
{
  "$schema": "https://biomejs.dev/schemas/1.9.4/schema.json",
  "vcs": {
    "enabled": true,
    "clientKind": "git",
    "useIgnoreFile": true
  },
  "files": {
    "ignoreUnknown": false,
    "include": [
      "packages/**/src/**",
      "packages/**/test/**",
      "scripts/**",
      "*.json",
      "*.md"
    ],
    "ignore": [
      "**/dist/**",
      "**/coverage/**",
      "**/node_modules/**",
      "**/.tsbuildinfo"
    ]
  },
  "formatter": {
    "enabled": true,
    "indentStyle": "space",
    "indentWidth": 2,
    "lineWidth": 100,
    "lineEnding": "lf"
  },
  "organizeImports": {
    "enabled": true
  },
  "linter": {
    "enabled": true,
    "rules": {
      "recommended": true,
      "style": {
        "noNonNullAssertion": "error",
        "useImportType": "error",
        "useNodejsImportProtocol": "error",
        "useNamingConvention": "off",
        "noParameterAssign": "error"
      },
      "complexity": {
        "noUselessTypeConstraint": "error",
        "noStaticOnlyClass": "error"
      },
      "correctness": {
        "noUnusedVariables": "warn",
        "noUnusedImports": "error",
        "useExhaustiveDependencies": "off"
      },
      "suspicious": {
        "noExplicitAny": "error",
        "noConsoleLog": "error",
        "noConsole": "error"
      },
      "performance": {
        "noAccumulatingSpread": "warn"
      }
    }
  },
  "javascript": {
    "formatter": {
      "quoteStyle": "double",
      "semicolons": "always",
      "trailingCommas": "all",
      "arrowParentheses": "always"
    }
  },
  "json": {
    "parser": {
      "allowComments": true,
      "allowTrailingCommas": true
    }
  }
}
```

`noConsole`이 error라 logger 통과를 강제한다. CLI entrypoint의 최종 stdout/stderr 출력처럼 예외가 필요한 경우에만 좁은 범위에서 `// biome-ignore lint/suspicious/noConsole: CLI boundary` 주석을 사용한다.

## 8. vitest 설정

루트 `vitest.config.ts`:

```typescript
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: false,
    environment: "node",
    include: ["packages/*/test/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**", "**/integration/discord.test.ts"],
    pool: "forks",
    poolOptions: {
      forks: {
        singleFork: false,
        maxForks: 4,
      },
    },
    testTimeout: 10_000,
    hookTimeout: 10_000,
    teardownTimeout: 5_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "lcov"],
      include: ["packages/*/src/**/*.ts"],
      exclude: [
        "**/types.ts",
        "**/*.test.ts",
        "**/index.ts",
        "**/test-utils/**",
      ],
      thresholds: {
        statements: 75,
        branches: 70,
        functions: 75,
        lines: 75,
      },
    },
  },
});
```

`integration/discord.test.ts`는 실제 Discord token이 필요한 시나리오. 평소 CI에서는 제외, 전용 job에서 별도 실행.

각 패키지가 자체 config 필요하면 `packages/<name>/vitest.config.ts`로 override. 기본은 root 사용.

## 9. tsup 설정

각 패키지는 `tsup.config.ts`를 둔다. 단순 패키지도 동일 template을 사용해 빌드 결과를 예측 가능하게 유지한다:

```typescript
import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  dts: true,
  splitting: false,
  sourcemap: true,
  clean: true,
  target: "node20",
  platform: "node",
  tsconfig: "./tsconfig.build.json",
  external: [/^@pi-via-discord\//, /^node:/],
});
```

`external`로 workspace 내부 패키지는 번들에 포함하지 않음. node:* 도 external (당연).

`@pi-via-discord/cli`만 entry가 `src/bin/pi-via-discord.ts`. tsup이 shebang 자동 보존 (tsup 8.x 기본 동작).

## 10. .gitignore

```
node_modules/
dist/
coverage/
*.tsbuildinfo

# OS
.DS_Store
Thumbs.db

# Editor
.vscode/
.idea/
*.swp

# Local data
.pi-via-discord/
*.sqlite
*.sqlite-journal
*.sqlite-wal
*.sqlite-shm
*.bak

# Env
.env
.env.local

# Logs
*.log
logs/

# Coverage
*.lcov
.nyc_output/
```

## 11. .npmrc

```
engine-strict=true
save-exact=false
fund=false
audit=false
```

`engine-strict=true`로 Node 버전 강제. `save-exact=false`로 caret(`^`) 사용 (보안 패치 자동 적용).

## 12. .editorconfig

```
root = true

[*]
indent_style = space
indent_size = 2
end_of_line = lf
charset = utf-8
trim_trailing_whitespace = true
insert_final_newline = true

[*.md]
trim_trailing_whitespace = false
```

## 13. .gitattributes

```
* text=auto eol=lf
*.sh text eol=lf
*.cmd text eol=crlf
*.bat text eol=crlf
```

Windows 사용자의 git autocrlf 설정과 무관하게 일관된 LF 유지. .cmd/.bat만 CRLF.

## 14. .nvmrc

```
20.18.0
```

## 15. scripts/chmod-bin.mjs

```javascript
#!/usr/bin/env node
import { chmod } from "node:fs/promises";
import process from "node:process";

const target = process.argv[2];
if (!target) {
  process.stderr.write("usage: node scripts/chmod-bin.mjs <path>\n");
  process.exit(2);
}

if (process.platform !== "win32") {
  await chmod(target, 0o755);
}
```

Windows에서는 npm이 `.cmd` shim을 만들기 때문에 no-op이다. POSIX에서는 shebang 실행을 위해 `755`를 부여한다.

## 16. scripts/dev.sh

```bash
#!/usr/bin/env bash
set -euo pipefail

# Build all packages once, then watch
echo "==> Initial build"
npm run build

echo "==> Starting watchers"
# tsup watch in parallel for each package
trap 'kill $(jobs -p) 2>/dev/null || true' EXIT

for pkg in types platform config redaction observability storage git pi-runner approval discord core cli; do
  (cd "packages/$pkg" && npm run dev) &
done

wait
```

Windows 개발자용 PowerShell 버전(`scripts/dev.ps1`)도 동일 동작을 제공한다. dev process orchestration은 `tsx` + npm script만 사용하고, `concurrently` 같은 추가 dev dependency는 도입하지 않는다.

## 17. scripts/ci-check.sh

```bash
#!/usr/bin/env bash
set -euo pipefail

echo "==> Install"
npm ci

echo "==> Lint + format check"
npm run check

echo "==> Typecheck"
npm run typecheck

echo "==> Build"
npm run build

echo "==> Test"
npm run test:coverage
```

CI는 이 한 줄(`bash scripts/ci-check.sh`)로 충분.

## 18. AGENTS.md (root)

```markdown
# pi-via-discord agent context

This repository implements a Discord bot for the pi coding agent.

## Quick rules for AI coding agents

- Always read `docs/implementation/00-overview.md` first.
- For each task, find the matching spec under `docs/implementation/` and read its §1~§5 before coding.
- Use `npm run typecheck` and `npm run check` after every file change.
- Never write to `.pi-via-discord/` directories — that's runtime state.
- Tests use vitest. Run `npm test -- --reporter=verbose` for output.

## Source of truth

- Architecture: `docs/architecture.md`
- Implementation specs: `docs/implementation/`
- Decisions: `docs/implementation/99-decisions.md`
```

## 19. 개발 셋업 가이드

`README.md`의 핵심 부분(시니어용):

```markdown
## Development setup

Prerequisites:
- Node.js >= 20.18.0 (use nvm: `nvm install`)
- npm >= 10 (bundled with Node 20)
- git
- For child pi: `npm install -g @earendil-works/pi-coding-agent` (or use --no-pi for tests that don't need it)

Clone & install:
\`\`\`
git clone <repo>
cd pi-via-discord
npm install
\`\`\`

Build:
\`\`\`
npm run build
\`\`\`

Test:
\`\`\`
npm test
\`\`\`

Dev mode (watch all packages):
\`\`\`
npm run dev
\`\`\`

Typecheck (project references):
\`\`\`
npm run typecheck
\`\`\`

Lint + format:
\`\`\`
npm run check        # check only
npm run check:fix    # auto-fix
\`\`\`

Run locally (after build):
\`\`\`
DISCORD_TOKEN=... PI_VIA_DISCORD_OWNER_USER_ID=... node packages/cli/dist/bin/pi-via-discord.js start
\`\`\`

Or via npm link for global `pi-via-discord` binary:
\`\`\`
cd packages/cli && npm link
pi-via-discord start
\`\`\`
```

## 20. Dependency and Toolchain Matrix

이 표가 build/deploy dependency version의 단일 권위다. 각 package의 `package.json`, CI workflow, release script, runtime startup check는 이 표와 일치해야 한다.

| Area | Dependency | Required version/policy | Enforced by |
|---|---|---|---|
| Node runtime | Node.js | `>=20.18.0 <25` | `package.json engines`, startup check |
| Package manager | npm | `>=10 <12` | CI `npm --version` check |
| TypeScript | `typescript` | `^5.6.0` | root `devDependencies` |
| Bundler | `tsup` | `^8.3.0` | root `devDependencies` |
| TS runner | `tsx` | `^4.19.0` | root `devDependencies` |
| Formatter/lint | `@biomejs/biome` | `^1.9.0` | root `devDependencies` |
| Test runner | `vitest` | `^2.1.0` | root `devDependencies` |
| Coverage | `@vitest/coverage-v8` | `^2.1.0` | root `devDependencies` |
| Discord | `discord.js` | `^14.16.0` | package dependency |
| SQLite binding | `better-sqlite3` | `^11.5.0`; native build must succeed for current Node ABI | package dependency + install smoke test |
| Process spawn | `execa` | `^9.5.0` | package dependency |
| Logging | `pino` | `^9.5.0`; rotation is internal `RollingFileStream`, no external rotation package | package dependency |
| File lock | `proper-lockfile` | `^4.1.2` | package dependency |
| IDs | `ulid` | `^2.3.0` | package dependency |
| Config/schema | `zod` | `^3.23.0` | package dependency |
| Policy extension schema | `@sinclair/typebox` | `^0.32.0` | package dependency |
| Queue | `p-queue` | `^8.0.1` | package dependency |
| Glob matching | `minimatch` | `^10.0.1` | package dependency |
| YAML config | `yaml` | `^2.6.0` | package dependency |
| Git CLI | `git` | `>=2.30.0` | startup check |
| pi CLI | `pi` | `>=0.73.0` unless §07 supersedes with higher minimum | startup `pi --version` + probe |
| Windows supervisor toolchain | Go | `>=1.22 <1.27`; only needed to build missing Windows prebuilt helper | Windows CI + local fallback build |
| Windows supervisor release | `pi-via-discord-win-supervisor.exe` | prebuilt binary must be included in npm release package | release acceptance gate |

Package-specific `package.json` files may use caret ranges matching the table, but must not widen major versions. Raising a major version, lowering a minimum version, or changing the Go/Node/pi floor requires design-change review.

## 21. 에러 처리

빌드/lint/test 에러 메시지 표준:

- 빌드 실패: tsup이 그대로 출력. 시니어가 해석.
- typecheck 실패: tsc의 표준 에러 (경로:라인:컬럼).
- lint 실패: biome의 친절한 진단.
- test 실패: vitest의 stack trace.

추가 에러 처리는 각 패키지 spec의 §6에서 정의.

## 22. 동시성 정책

이 문서가 다루는 영역(빌드/test/dev)에서의 동시성:

- npm workspaces install은 자동 병렬.
- tsup watch는 각 패키지 독립 — 의존성 변경 시 자동 rebuild되지만 순서 보장 안 됨. 큰 변경 시 `npm run build`로 한 번 정리.
- vitest의 parallel 실행은 `pool: "forks"` + `maxForks: 4`.
- SQLite를 쓰는 integration test는 file lock 충돌을 피하기 위해 각 test가 별도 temp dir 사용 (test-utils가 제공).

## 23. 테스트 전략

이 문서 자체에 대한 테스트는 없음. 단, 시니어가 setup이 정상인지 확인하는 smoke test:

```bash
npm install
npm run typecheck   # 0 errors
npm run check       # 0 errors, 0 warnings
npm run build       # 모든 패키지 dist/ 생성
npm test            # 0 failures (테스트가 아직 없다면 0 tests)
```

이게 다 통과해야 시니어가 코드 작업 시작.

## 24. 구현 자유 영역 / 설계 변경 필수 영역

### 구현 자유

- 각 패키지 내부의 디렉토리 분할 (`src/internal/`, `src/lib/` 등)
- README.md 내용 (다른 spec과 충돌만 없으면)
- script 이름 (`build:fast` 같은 부가 script)
- vitest config의 파일 배치. 단, timeout/maxForks 기본값은 §13 acceptance gate의 값을 따른다.
- 패키지 내부 helper 모듈 분리
- Biome rule의 `warn` → `error` 격상. 반대 방향은 설계 변경 필수.

### 설계 변경 필수

- 패키지 이름 변경 (`@pi-via-discord/*` scope는 박힘)
- 패키지 의존 그래프 변경 (§3) — 순환 의존 생기는 변경
- TypeScript strict 옵션 완화 (`noUncheckedIndexedAccess: false` 등)
- Node 버전 변경
- 패키지 매니저 변경
- ESM에서 CJS로 전환
- biome.json의 `noExplicitAny`, `noConsole`, `noNonNullAssertion` 완화
- ADR-001 ~ ADR-020 어느 것이라도 위반하는 변경

## 25. 설계서 cross-ref

- 설계서 §26 (Package 구조): 이 문서의 §2와 §3.
- 설계서 §17.3 (Environment injection): pi-runner 패키지 의존 (zod, typebox 사용 위치).
- 설계서 §22 (Observability): observability 패키지 의존 (pino).
- 설계서 §23 (Config): config 패키지 의존 (zod, yaml).

## 26. 변경 영향

이 문서가 변경되면:

- ADR-001, 007, 008, 009의 결정이 영향받는다면 99 ADR을 먼저 변경.
- 패키지 의존 그래프 변경은 모든 다른 spec 문서의 §5 (외부 의존성)을 같이 봐야 함.
- bin/script 변경은 운영 문서와 사용자 가이드(README)를 같이 봐야 함.
