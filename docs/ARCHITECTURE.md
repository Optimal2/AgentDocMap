# AgentDocMap Architecture

AgentDocMap is a single-process Node.js command-line tool. It reads one
JavaScript repository (the *target*) and writes one folder of Markdown and
JSON files (the *packet*) that AI coding agents read before they open source
files. It has no server, no database, no network client and no configuration
file of its own.

This document is the architecture description for the repository. Every
statement cites the file it was checked against. Statements that could not be
checked are listed under [Unverified statements](#unverified-statements).
The [README](../README.md) holds the user-facing overview, the worked example
and the CLI reference.

## Contents

- [Purpose and scope](#purpose-and-scope)
- [Components](#components)
- [Runtime view](#runtime-view)
- [Data](#data)
- [Integration points](#integration-points)
- [Configuration](#configuration)
- [Security model](#security-model)
- [Build, packaging, versioning and deployment](#build-packaging-versioning-and-deployment)
- [Operations](#operations)
- [Known limits and trade-offs](#known-limits-and-trade-offs)
- [Unverified statements](#unverified-statements)

## Purpose and scope

AgentDocMap turns existing JSDoc comments and source structure into a compact
navigation packet. The goal is that an agent picks the right files and symbols
faster, not that it stops reading source (`CONTRIBUTING.md`).

In scope:

- One command, `generate` (`src/cli.js`).
- Two independent inputs from the target: JSDoc doclets from the JSDoc CLI in
  explain mode (`src/lib/jsdocDoclets.js`) and source structure from
  `@babel/parser` (`src/lib/sourceAnalyzer.js`).
- One merged map, `agent-map.json` with `schemaVersion: 1`
  (`buildAgentMap()` in `src/lib/mapBuilder.js`), and Markdown views of that
  map (`src/lib/writers.js`).

Deliberately out of scope:

- **No HTML documentation site.** JSDoc itself does that.
- **No AgentDocMap-specific annotations.** Targets keep ordinary JSDoc
  (`AGENTS.md`, `CONTRIBUTING.md`).
- **No TypeScript analysis.** The default file filter is
  `.js`, `.jsx`, `.mjs`, `.cjs` (`DEFAULT_INCLUDE_PATTERN` in
  `src/lib/fileInventory.js`), and the parser enables only the `jsx` plugin
  (`PARSER_PLUGINS` in `src/lib/sourceAnalyzer.js`).
- **No language model.** Summaries come from JSDoc text or from export and
  declaration names (`summarizeFile()` in `src/lib/mapBuilder.js`).
- **No network access.** No file under `src/` imports a network module; the
  only child processes are `node` running JSDoc and `git`.
- **No sandbox.** JSDoc runs with the target's own `jsdoc.json`
  (see [Security model](#security-model)).
- **No incremental mode and no cache.** Every run rebuilds the whole packet
  (`generateAgentDocs()` in `src/index.js`).

## Components

The whole tool is eleven source files: two at `src/` and nine in `src/lib/`.

```mermaid
flowchart LR
    subgraph Target["Target repository (input)"]
        PJ["package.json"]
        JC["jsdoc.json"]
        SRC["Source files"]
        GIT[".git"]
    end

    subgraph ADM["AgentDocMap (src/)"]
        CLI["cli.js"]
        IDX["index.js<br/>generateAgentDocs()"]
        INV["lib/fileInventory.js<br/>collectSourceFiles()"]
        ANA["lib/sourceAnalyzer.js<br/>analyzeSources()"]
        DOC["lib/jsdocDoclets.js<br/>collectJsdocDoclets()"]
        GI["lib/gitInfo.js<br/>getGitInfo()"]
        MB["lib/mapBuilder.js<br/>buildAgentMap()"]
        WR["lib/writers.js<br/>writeAgentDocs()"]
        OG["lib/outputGuard.js<br/>assertSafeCleanOutputDirectory()"]
        PS["lib/projectSignals.js"]
        FU["lib/fsUtils.js"]
    end

    subgraph Ext["Child processes"]
        JSD["node node_modules/jsdoc/jsdoc.js -X"]
        GITX["git"]
    end

    OUT["Output packet (--out)"]

    CLI --> IDX
    IDX --> INV
    IDX --> ANA
    IDX --> DOC
    IDX --> GI
    IDX --> MB
    IDX --> WR
    IDX --> FU
    PJ --> IDX
    JC --> IDX
    JC --> JSD
    SRC --> INV
    SRC --> ANA
    SRC --> JSD
    GIT --> GITX
    DOC --> JSD
    GI --> GITX
    MB --> INV
    MB --> PS
    MB --> FU
    WR --> OG
    WR --> PS
    WR --> FU
    INV --> FU
    DOC --> FU
    WR --> OUT
```

Arrows inside the AgentDocMap box are `import` statements in the named files.

| Component | Responsibility | Depends on |
| --- | --- | --- |
| `src/cli.js` | Parses `process.argv`, rejects unknown arguments, checks required options, prints two result lines, sets exit code 1 on any error. | `src/index.js` |
| `src/index.js` | `generateAgentDocs(options)`: the only orchestration function and the programmatic entry point used by the tests. Reads the target's `package.json` and `jsdoc.json`. | every `lib/` module below except `outputGuard.js` and `projectSignals.js` |
| `src/lib/fileInventory.js` | `collectSourceFiles()`: walks the include directories, applies the include and exclude patterns, drops sensitive file and directory names. Exports `isSensitiveFileName()`. | `fsUtils.js`, `node:fs` |
| `src/lib/sourceAnalyzer.js` | `analyzeSources()`: parses each file and records lines, imports (static, re-export and constant-specifier dynamic), exports, declarations, leading JSDoc summary, roles and risk patterns. | `@babel/parser`, `node:fs` |
| `src/lib/jsdocDoclets.js` | `collectJsdocDoclets()`: runs the JSDoc CLI from AgentDocMap's own `node_modules` and parses its JSON output. | `jsdoc` (as a child process), `fsUtils.js` |
| `src/lib/gitInfo.js` | `getGitInfo()`: commit, commit date, branch and dirty flag of the target. A failing `git` call yields `null` for the corresponding field, including the dirty flag. | `git` on `PATH` |
| `src/lib/mapBuilder.js` | `buildAgentMap()`: filters and normalizes doclets, attaches them to files, summarizes and scores files, resolves local imports, builds modules, package usage, cross-cutting signals and recommendations. `redactScript()` masks secrets in package scripts and dependency versions. | `fsUtils.js`, `fileInventory.js`, `projectSignals.js` |
| `src/lib/writers.js` | `writeAgentDocs()`: renders Markdown and JSON, allocates chunk names, computes the output budget and publishes the packet. | `outputGuard.js`, `projectSignals.js`, `fsUtils.js`, `node:crypto`, `node:timers/promises` |
| `src/lib/outputGuard.js` | `assertSafeCleanOutputDirectory()`: decides whether the output directory may be replaced. | `node:os`, `node:path` |
| `src/lib/projectSignals.js` | `ENTRYPOINT_FILE_NAMES`, `ENTRYPOINT_NAMES` and `isRuntimeEntrypointPath()`. The map builder imports `ENTRYPOINT_NAMES`; the writers import `isRuntimeEntrypointPath()`. | none |
| `src/lib/fsUtils.js` | Path, JSON and text helpers (`readJsonIfExists`, `normalizeRelativePath`, `firstSentence`, `truncateText`, `hasOwn`). | `node:fs` |

The runtime dependencies are `@babel/parser` and `jsdoc` (`package.json`).
There are no development dependencies; tests use the built-in `node:test`
runner.

## Runtime view

### Processes

One run is one `node` process. It starts at most five short-lived child
processes and no long-lived one:

- Four `git` commands in parallel, in the target directory
  (`getGitInfo()` in `src/lib/gitInfo.js`). They are skipped with
  `--source-metadata none` (`src/index.js`).
- One `node` process running `node_modules/jsdoc/jsdoc.js -X`, started with
  `spawnSync`, so the parent blocks until JSDoc finishes
  (`src/lib/jsdocDoclets.js`). Its working directory is the target root.

```mermaid
flowchart TB
    subgraph Host["Developer workstation or CI runner"]
        subgraph Proc["node src/cli.js generate"]
            GEN["generateAgentDocs()"]
        end
        JS["child: node jsdoc.js -X<br/>cwd = target root"]
        GT["child: git (4 commands)<br/>cwd = target root"]
        subgraph FS["Local file system"]
            ADMDIR["AgentDocMap checkout<br/>src/, node_modules/"]
            TGT["Target repository<br/>sources are only read;<br/>git may refresh .git/index"]
            OUTD["Output directory<br/>replaced after staging"]
        end
    end

    GEN --> JS
    GEN --> GT
    JS --> TGT
    GT --> TGT
    GEN --> TGT
    GEN --> OUTD
    ADMDIR --> Proc
```

The output directory may be inside the target (for example
`<target>/docs-agent`); that is the only place the AgentDocMap process itself
writes in a target (`test/outputGuard.test.js`, "allows cleaning docs-agent
inside the target repository root"). The child processes are a separate
matter: `git status` can rewrite the target's `.git/index`, and a JSDoc
plugin can do anything. See
[Git (child process contract)](#git-child-process-contract) and
[Trust boundaries](#trust-boundaries).

### Flow 1: `generate`, from command line to packet

```mermaid
sequenceDiagram
    autonumber
    participant U as Caller (shell, npm script, CI)
    participant CLI as src/cli.js
    participant IDX as src/index.js
    participant GI as lib/gitInfo.js
    participant INV as lib/fileInventory.js
    participant ANA as lib/sourceAnalyzer.js
    participant DOC as lib/jsdocDoclets.js
    participant MB as lib/mapBuilder.js
    participant WR as lib/writers.js
    participant OG as lib/outputGuard.js

    U->>CLI: generate --target T --out O
    CLI->>CLI: parseArgs(), check --target, --out, --source-metadata
    CLI->>IDX: generateAgentDocs(options)
    IDX->>IDX: read T/package.json and T/jsdoc.json
    IDX->>GI: getGitInfo(T) unless --source-metadata none
    GI-->>IDX: commit, commitDate, branch, dirty
    IDX->>INV: collectSourceFiles()
    INV-->>IDX: sorted list of source files
    IDX->>ANA: analyzeSources()
    ANA-->>IDX: one record per file
    IDX->>DOC: collectJsdocDoclets()
    DOC-->>IDX: raw JSDoc doclets
    IDX->>MB: buildAgentMap()
    MB-->>IDX: map (schemaVersion 1)
    IDX->>WR: writeAgentDocs(outDir, map, clean, targetRoot)
    WR->>OG: assertSafeCleanOutputDirectory() when clean
    WR->>WR: render outputs, compute BUDGET.md, stage and replace O when clean
    WR-->>IDX: list of written files
    IDX-->>CLI: outDir, outputFiles, stats
    CLI-->>U: two summary lines, exit code 0
```

Step by step:

1. `parseArgs()` reads the command and options. An unknown argument throws
   `Unknown argument` (`src/cli.js`).
2. `main()` requires `--target` and `--out` and accepts only `git` or `none`
   for `--source-metadata` (`src/cli.js`).
3. `generateAgentDocs()` requires `--target` and `--out`, fails when the
   target is missing, unreadable or not a directory, then resolves both paths
   to absolute paths and reads `package.json` and `jsdoc.json` from the target
   root. A missing file gives `null`; a file with invalid JSON throws
   (`readJsonIfExists()` in `src/lib/fsUtils.js`). A run that finds no source
   files throws instead of writing an empty packet, so an existing packet is
   left untouched (`src/index.js`).
4. Git metadata is read, or replaced by four `null` values with
   `--source-metadata none` (`src/index.js`).
5. `collectSourceFiles()` walks each include directory; an include that names
   a single file reads that file directly. A missing or unreadable explicitly
   configured entry warns and is skipped (the default `src` and `server`
   entries stay silent when they legitimately miss). A directory or file that
   exists but cannot be read always warns and is skipped by the inventory;
   JSDoc reads the same paths on its own and can still end the run in step 7.
   The result is sorted by relative path (`src/lib/fileInventory.js`).
6. `analyzeSources()` reads and parses the files one at a time
   (`src/lib/sourceAnalyzer.js`). A parse exception or recovered Babel error
   is stored in the file's `parseError` field and does not stop the run.
7. `collectJsdocDoclets()` runs JSDoc. A missing JSDoc installation, a
   non-zero exit code or unparsable output throws and ends the run
   (`src/lib/jsdocDoclets.js`). Nothing has been written at this point, so an
   existing packet is left untouched.
8. `buildAgentMap()` merges both inputs (see [Flow 2](#flow-2-how-the-map-is-built)).
9. `writeAgentDocs()` checks the destination in clean mode, renders the
   files in memory and computes `BUDGET.md`. It writes the packet to a
   temporary sibling directory, takes a per-output swap lock, moves the old
   directory aside and renames the staged directory into place. If that
   rename fails, it restores the previous packet. It removes the backup
   after publishing the new packet. With `--no-clean` it writes in place
   (`src/lib/writers.js`).
10. `src/cli.js` prints `AgentDocMap wrote <n> files to <dir>` and
    `Indexed <n> files and <n> JSDoc doclets.`

### Flow 2: how the map is built

All steps are in `src/lib/mapBuilder.js`.

1. **Normalize doclets** (`normalizeDoclets()`). Doclets of kind `package` are
   dropped. Doclets whose file name or directory is sensitive are dropped
   (`isSensitiveRelativePath()`). Doclets that are
   `undocumented`, or that have no text, no parameters, no return value, no
   example and no structural kind, are dropped (`isAgentUsefulDoclet()`).
   HTML is stripped (`plainText()`), the description is cut to the first
   sentence and 180 characters (`firstSentence()`), and parameter and return
   descriptions to 140 characters.
2. **Attach doclets to files.** A doclet for a file that the inventory did not
   list creates a placeholder record with `lines: null`
   (`createVirtualFile()`).
3. **Summarize each file** (`summarizeFile()`). The order is: a `@module`
   doclet, the leading file-level JSDoc block, the best-scoring doclet, the
   export names, the declaration names, then a fixed "no summary" text. Each
   file gets `summaryConfidence` (`high`, `medium`, `low`) and `summarySource`
   (`module-doclet`, `leading-jsdoc`, `doclet`, `source-export`,
   `source-declaration`, `none`).
4. **Resolve imports.** A specifier starting with `./` or `../` is a local
   import. Re-exports (`export { x } from`, `export * from`,
   `export * as ns from`) count as imports too, so barrel files raise the
   `incomingLocalImports` of the files they re-export. `resolveLocalImport()`
   tries the exact path, then `.js`, `.jsx`, `.mjs`, `.cjs`, then `index.js`
   and `index.jsx`. Every other specifier is a package import. Each resolved
   local import adds one to the target file's `incomingLocalImports`.
5. **Score each file** (`scoreFile()`): 80 for an entrypoint file name, 20 for
   a path under `server/`, 8 per incoming local import up to 60, 5 per export
   up to 30, 3 per doclet up to 24, and 1 per 120 lines up to 20.
6. **Aggregate.** `countPackageUsage()` counts imports per package and skips
   `node:` specifiers. `buildModules()` groups files by `moduleKeyForPath()`
   and keeps the eight highest-scoring files per module. `buildCrossCutting()`
   groups files by role and by risk pattern. The top 20 files by score become
   `importantFiles`. `buildRecommendations()` adds advisory sentences.
7. **Redact.** `redactPackageScripts()` masks secrets in the target's package
   scripts before they enter the map, including credentials in URLs of any
   scheme (`postgres://`, `mongodb://`, `ssh://`, ...).

### Flow 3: a consumer regenerates and verifies its committed packet

This flow runs in the consuming repository, not here. OpenDocViewer is the
verified example (see [Integration points](#integration-points)).

1. The consumer checks out AgentDocMap at a pinned Git revision next to its
   own checkout and runs `npm ci` in it.
2. The consumer's wrapper script runs `src/cli.js generate` with
   `--out docs-agent --generated-at committed-docs --source-metadata none`.
3. The consumer's verification step fails the build if `docs-agent/` differs
   from what is committed.

AgentDocMap supports this flow through deterministic output: with a fixed
`--generated-at` and `--source-metadata none`, two runs over the same source
produce identical files (`test/concurrency.test.js`, "produces deterministic
output across isolated parallel runs"). Explicit text sorting uses
`compareText()` from `src/lib/fsUtils.js`, which compares UTF-16 code units
without depending on the runtime locale.

## Data

AgentDocMap has no data store. The only persisted data is the output packet,
and its owner is whoever commits or publishes it.

### What is read

| Input | Read by | Used for |
| --- | --- | --- |
| `<target>/package.json` | `src/index.js` | `name`, `version`, `description`, `scripts`, `dependencies`, `devDependencies` (`buildAgentMap()`). |
| `<target>/jsdoc.json` | `src/index.js`, and the JSDoc child process | `source.include`, `source.includePattern`, `source.excludePattern` for the inventory; the whole file for `jsdoc -c`. |
| Source files | `src/lib/sourceAnalyzer.js`, and the JSDoc child process | Structure and doclets. |
| Git metadata of the target | `src/lib/gitInfo.js` | `sourceCommit`, `sourceBranch`, `sourceDirty`, and the default `--generated-at`. |

### What is written

Everything is written below `--out` by `writeAgentDocs()` in
`src/lib/writers.js`. The file set is fixed apart from the chunks.

| File | Content | Renderer |
| --- | --- | --- |
| `AGENT_CONTEXT.md` | Entry point: project, read order, stats, high-signal files, recommendations. | `renderAgentContext` |
| `MODULES.md` | Modules with file, line and symbol counts. | `renderModules` |
| `FILE_MAP.md` | Every file with summary, imports, exports and JSDoc density. | `renderFileMap` |
| `ENTRYPOINTS.md` | Package scripts (redacted), startup files, import hubs. | `renderEntrypoints` |
| `DEPENDENCIES.md` | Declared packages joined with observed imports; undeclared imports. | `renderDependencies` |
| `CROSS_CUTTING.md` | Files by role and by risk pattern. | `renderCrossCutting` |
| `SYMBOL_INDEX.md` | JSDoc-backed symbols per file. | `renderSymbolIndex` |
| `REPORT.md` | Coverage, parse errors, low-confidence summaries. | `renderReport` |
| `BUDGET.md` | Size and token estimate of the other outputs, one token per four characters. | `renderBudget` |
| `chunks/<module>.md` | One file per module. | `renderModuleChunk` |
| `agent-map.json` | The full map. | `toJsonString` |
| `symbol-index.json` | The `symbols` array on its own. | `toJsonString` |

Chunk file names come from the module name with every run of characters
outside `A-Z`, `a-z`, `0-9`, `.`, `_` and `-` replaced by a single `_`
(`safeFileName()`). When two modules map to the
same name, compared case-insensitively, each gets a suffix of 16 hexadecimal
characters from the SHA-256 of its module name (`buildChunkPaths()`;
`test/writers.test.js`, "preserves chunks whose sanitized module names
collide").

### The map schema

`agent-map.json` is the contract for machine consumers. Its `schemaVersion`
is the constant `1` in `buildAgentMap()`. Every Markdown file is a view of
this map.

```mermaid
classDiagram
    class AgentMap {
        schemaVersion = 1
        project
        generated
        stats
        recommendations : string[]
        packageUsage : PackageUsage[]
        importantFiles : FilePointer[]
        crossCutting
        modules : Module[]
        files : File[]
        symbols : Symbol[]
    }
    class Project {
        name
        packageName
        packageVersion
        description
        packageScripts : redacted
        dependencies
        devDependencies
    }
    class Generated {
        by = "AgentDocMap"
        atUtc
        sourceMetadata : git or none
        sourceCommit
        sourceBranch
        sourceDirty
    }
    class Stats {
        fileCount
        sourceLineCount
        docletCount
        documentedFileCount
        lowConfidenceSummaryCount
        parseErrorCount
        packageDependencyCount
        devDependencyCount
        estimatedSourceTokens
    }
    class File {
        path
        lines
        extension
        jsdocBlockCount
        sourceSummary
        imports : Import[]
        exports : Export[]
        declarations : Declaration[]
        parseError
        signals : roles, riskPatterns
        doclets : Symbol[]
        moduleKey
        localImports : Import[]
        packageImports : Import[]
        incomingLocalImports
        importanceScore
        summary
        summaryConfidence : high, medium, low
        summarySource
    }
    class Import {
        source
        specifiers : string[]
        line
        kind : static or dynamic
        resolved
    }
    class Symbol {
        id
        name
        longname
        kind
        scope
        file
        line
        description
        params
        returns
        examples : count
    }
    class Module {
        name
        fileCount
        lineCount
        docletCount
        importantFiles : FilePointer[]
    }
    class FilePointer {
        path
        score
        lines
        incomingLocalImports
        doclets : count
        summary
        summaryConfidence
    }
    class PackageUsage {
        packageName
        importCount
        dynamicImportCount
        files : string[]
    }
    class CrossCutting {
        roles : role, files[]
        riskPatterns : key, description, files[]
    }

    AgentMap *-- Project
    AgentMap *-- Generated
    AgentMap *-- Stats
    AgentMap *-- "0..*" File
    AgentMap *-- "0..*" Symbol
    AgentMap *-- "0..*" Module
    AgentMap *-- "0..*" PackageUsage
    AgentMap *-- CrossCutting
    AgentMap o-- "0..20" FilePointer : importantFiles
    File *-- "0..*" Import
    File o-- "0..*" Symbol : doclets
    Module o-- "0..8" FilePointer
    Import ..> File : resolved path
```

Field names match the JSON keys. The diagram is derived from the object
returned by `buildAgentMap()` and from `toFilePointer()`, `buildModules()`,
`countPackageUsage()` and `buildCrossCutting()` in `src/lib/mapBuilder.js`,
and from the record built by `analyzeFile()` in `src/lib/sourceAnalyzer.js`.

Notes on the schema:

- `resolved` exists only on entries of `localImports`. It is `null` when no
  candidate file is in the inventory.
- `generated.atUtc` holds whatever `--generated-at` was given. It is a free
  text label, not necessarily a UTC timestamp (`src/index.js`).
- `lines` is `null` and `signals` is absent on placeholder records created by
  `createVirtualFile()`.
- `signals.roles` values are `hook`, `context`, `worker`, `test`, `config`
  (`detectRoles()` in `src/lib/sourceAnalyzer.js`).
- `signals.riskPatterns` keys are `dangerouslySetInnerHTML`, `eval`,
  `innerHTML`, each with at most 12 line numbers per file (`RISK_PATTERNS`,
  `MAX_RISK_PATTERN_LINES`).
- `test/generate.test.js` ("the generated fixture uses the field names
  buildAgentMap emits") and `test/writers.test.js` bind the writers to these
  field names.

### Module keys

`moduleKeyForPath()` decides which chunk a file belongs to:

| Path | Module key |
| --- | --- |
| `server/...` | `server` |
| `src/components/<folder>/...` | `src/components/<folder>` |
| `src/components/<file>` | `src/components` |
| `src/<name>/...` or `src/<file>` | `src/<name>` or `src/<file>` |
| anything else | the first path segment |

## Integration points

### Target repository (input contract)

The target needs no AgentDocMap-specific file. The contract is the table in
[What is read](#what-is-read) plus these defaults from
`src/lib/fileInventory.js`:

- Include directories: `src` and `server` when `source.include` is missing or
  empty (`DEFAULT_INCLUDE`).
- Include pattern: `\.(js|jsx|mjs|cjs)$` when `source.includePattern` is
  missing.
- Exclude pattern: paths containing `node_modules/`, `dist/`, `docs/`,
  `coverage/`, `.git/` or `.agentdocmap/` when `source.excludePattern` is
  missing.
- Directories named `node_modules`, `dist`, `docs`, `coverage`, `.git` and
  `.agentdocmap` are never entered, whatever the patterns say (`walk()`).

### JSDoc (child process contract)

`collectJsdocDoclets()` runs
`node <AgentDocMap>/node_modules/jsdoc/jsdoc.js -X -c <target>/jsdoc.json`
with the target root as working directory. `-X` makes JSDoc print its doclets
as JSON on standard output instead of generating a site. Without a
`jsdoc.json` the arguments are `-X -r` plus whichever of the `src` and `server`
directories exist (no doclets are collected when neither exists). Standard output is limited to 80 MiB
(`maxBuffer` in `src/lib/jsdocDoclets.js`).

The JSDoc version is the one in AgentDocMap's `package-lock.json`, not one
installed in the target.

### Git (child process contract)

`getGitInfo()` runs `git rev-parse HEAD`, `git show -s --format=%cI HEAD`,
`git branch --show-current` and `git status --short` in the target
(`src/lib/gitInfo.js`). No other Git command is run. Every command receives
`-c core.fsmonitor=false` and the caller's environment plus
`GIT_OPTIONAL_LOCKS=0`. Two consequences follow from how Git works:

- Optional index refreshes are disabled, so `git status` does not take an
  optional lock to rewrite the target's `.git/index`. None of the four
  commands changes tracked content, the work tree or history.
- Git still reads the target's other `.git/config` settings, but the explicit
  `core.fsmonitor=false` override prevents that setting from starting the
  program named by the target.

`--source-metadata none` starts no `git` process at all (`src/index.js`).

When a `git` call fails, for example because `git` is missing or the target
is not a Git repository, its corresponding field becomes `null`
(`getGitInfo()`). `sourceDirty: false` means status was read and was empty;
`sourceDirty: null` means status is unknown or `--source-metadata none` was used.

### Consumers of the packet

- **AI agents and people** read `AGENT_CONTEXT.md` first; the read order is
  rendered into that file (`renderAgentContext()` in `src/lib/writers.js`).
- **Programs** read `agent-map.json` or `symbol-index.json`. The contract is
  `schemaVersion: 1` and the field names in
  [The map schema](#the-map-schema).

### OpenDocViewer (dependent repository)

[OpenDocViewer](https://github.com/Optimal2/OpenDocViewer) depends on this
repository, and this repository depends on OpenDocViewer for validation.

OpenDocViewer depends on AgentDocMap:

- It pins an AgentDocMap Git revision and a Node version in its
  `scripts/agent-docs-environment.json`.
- Its wrapper `scripts/generate-agent-docs.mjs` (`npm run doc:agent`) calls
  `src/cli.js generate`. The contract is the CLI: the command name, the option
  names and the output file set.
- Its workflow `.github/workflows/agent-docs.yml` checks out AgentDocMap at
  the pinned revision, regenerates `docs-agent/` and runs
  `node scripts/verify-agent-docs-fresh.mjs`.
- Its workflow `.github/workflows/release.yml` checks out AgentDocMap into
  `_tools/AgentDocMap` and attaches the packet to the release as
  `OpenDocViewer-agent-docs-<tag>.zip`.

A change here that alters generated output therefore needs a matching
`docs-agent/` regeneration in OpenDocViewer when its pin moves
(`CONTRIBUTING.md`, "Downstream Impact").

AgentDocMap depends on OpenDocViewer:

- `npm run build:odv` reads a sibling checkout at `../OpenDocViewer` and
  rewrites `examples/opendocviewer-agent-docs/` (`package.json`).
- `npm run validate` runs the tests and then `build:odv`, so it fails without
  that checkout.
- CI checks out the default branch of `Optimal2/OpenDocViewer` next to this
  repository (`.github/workflows/ci.yml`). A breaking change in
  OpenDocViewer's `jsdoc.json` or sources can therefore fail CI here.

### External systems, protocols and ports

None. AgentDocMap opens no socket and listens on no port. CI uses GitHub
Actions and the npm registry to install dependencies
(`.github/workflows/ci.yml`).

## Configuration

AgentDocMap has no configuration file and reads no environment variable for
its own settings. `src/lib/outputGuard.js` reads `HOME`, `USERPROFILE`,
`LOCALAPPDATA`, `APPDATA`, `ProgramData`, `ProgramFiles`,
`ProgramFiles(x86)`, `SystemRoot` and `SystemDrive` only to build the list of
directories it refuses to delete. It also calls `os.tmpdir()`, which Node
derives from `TMPDIR`, `TMP` or `TEMP`; whoever sets those variables decides
which directory counts as the temporary directory where `agentdocmap-*`
output directories may be deleted.

Settings come from two places, and they do not overlap:

1. **Command-line options** control the run (`src/cli.js`).
2. **The target's `jsdoc.json`** controls which files are scanned
   (`src/lib/fileInventory.js`).

| Setting | Default | Effect |
| --- | --- | --- |
| `--target <path>` | required | Target repository root. |
| `--out <path>` | required | Output directory. |
| `--project-name <name>` | `package.json` `name`, then the folder name | Display name (`src/index.js`). |
| `--generated-at <text>` | target commit date, then the current time | Label written into the packet. A fixed value makes output reproducible. |
| `--source-metadata git\|none` | `git` | `none` skips Git and writes no commit, branch or dirty flag. |
| `--no-clean` | clean is on | Writes in place and skips the output directory guard. |
| `jsdoc.json` `source.include` | `src`, `server` | Directories to scan. Each entry is resolved with `path.resolve(targetRoot, entry)`; generation fails if the result is outside the target. Absolute paths inside the target are allowed. |
| `jsdoc.json` `source.includePattern` | `.js/.jsx/.mjs/.cjs` | File filter, compiled with `new RegExp()`. |
| `jsdoc.json` `source.excludePattern` | see [Integration points](#integration-points) | Path filter. A custom pattern replaces the default pattern. |

The settings that change behaviour most:

- `--generated-at` together with `--source-metadata none` decides whether a
  committed packet stays byte-stable between commits.
- With `--no-clean`, files from an earlier run that are no longer produced
  stay in place. A failed write can leave a partially updated packet.
- `source.include` decides the whole scope of the packet.

Limits such as "top 20 important files" or "12 symbols per file" are
constants in `src/lib/mapBuilder.js` and `src/lib/writers.js`
(`MAX_IMPORTANT_FILES_DISPLAY`, `MAX_IMPORT_HUBS_DISPLAY`, `MAX_REPORT_ITEMS`,
`MAX_IMPORTS_DISPLAY`, `MAX_SYMBOLS_PER_FILE_DISPLAY`,
`MAX_USAGE_FILES_DISPLAY`). They are not configurable.

## Security model

AgentDocMap has no users, no authentication and no authorisation. It runs
with the file-system rights of the person or CI job that starts it. The
security model is about three things: what it executes, what it reads into
the packet, and what it deletes.

### Trust boundaries

```mermaid
flowchart LR
    subgraph Trusted["Trusted: AgentDocMap checkout"]
        CODE["src/ and node_modules/"]
    end
    subgraph Semi["Must be trusted: target repository"]
        CFG["jsdoc.json (may list plugins)"]
        GCFG[".git/config (may name programs)"]
        TSRC["source files and package.json"]
    end
    subgraph Pub["Possibly public: output packet"]
        PKT["Markdown and JSON"]
    end

    CFG -- "loaded by the JSDoc child process" --> CODE
    GCFG -- "read by the git child processes" --> CODE
    TSRC -- "parsed, never executed" --> CODE
    CODE -- "filtered, redacted, mostly escaped" --> PKT
```

- **The target's `jsdoc.json` is executable input.** JSDoc loads the
  `plugins` it lists, so a hostile target can run code in the JSDoc child
  process (`SECURITY.md`, `src/lib/jsdocDoclets.js`). Run AgentDocMap only on
  repositories you trust.
- **The target's Git configuration is still input.** In the default mode
  `--source-metadata git`, the `git` child processes read the target's
  `.git/config`. AgentDocMap overrides `core.fsmonitor=false` and sets
  `GIT_OPTIONAL_LOCKS=0`; `--source-metadata none` avoids Git completely.
- **Source files are data.** `@babel/parser` builds a syntax tree; no target
  code is imported or evaluated (`src/lib/sourceAnalyzer.js`).
- **The JSDoc child process chooses its own files.** The sensitive-name
  filters below apply to AgentDocMap's inventory and to the packet. They do
  not limit what JSDoc reads from disk.
- **The packet may be published.** Text from the target is filtered, redacted
  and, in most places, escaped on the way out, as described below. Review a
  packet before publishing it.

### Protections

- **Sensitive files are kept out of the inventory.** `collectSourceFiles()`
  skips files matching `SENSITIVE_NAME_PATTERNS` (`.env*`, key and
  certificate extensions, SSH key names, `.npmrc`-style files, `secret.*` and
  `token.*`-style names, `*.local.*` configs) and does not enter directories
  in `SENSITIVE_DIRECTORY_NAMES` (`secrets`, `credentials`, `passwords`,
  `tokens`, `.aws`, `.env` and their singular forms)
  (`src/lib/fileInventory.js`, `test/secretSafety.test.js`).
- **Doclets from sensitive files and directories are dropped.**
  `normalizeDoclets()` filters on the doclet's file name with
  `isSensitiveFileName()` and on its directory with `isSensitiveRelativePath()`
  (`src/lib/mapBuilder.js`, `src/lib/fileInventory.js`; `test/secretSafety.test.js`).
  JSDoc still reads such files from disk; see
  [Known limits](#known-limits-and-trade-offs).
- **Package scripts and dependency versions are redacted.** `redactScript()` masks `KEY=value`
  assignments whose key contains `TOKEN`, `SECRET`, `PASSWORD`, `PASS`,
  `API_KEY`, `AUTH`, `CREDENTIAL` or `PRIVATE_KEY`, `Authorization` header
  values, credentials in URLs and npm `_authToken` values
  (`SENSITIVE_SCRIPT_REPLACEMENTS` in `src/lib/mapBuilder.js`). Keys ending in
  `_EXPIRY`, `_DAYS`, `_NAME`, `_PATH`, `_ID` or `_SANTA` are left readable
  (`NON_SECRET_KEY_SUFFIXES`).
- **Most untrusted text is escaped.** Summaries, descriptions, symbol names,
  script names and commands, declared package names and versions, and file
  paths in lists and tables are escaped or wrapped in a safely fenced
  code span before they are placed in Markdown text, table cells and HTML
  fragments (`escapeMarkdownInline()`, `escapeMarkdownTableCell()`,
  `escapeHtmlText()`, `formatMarkdownCode()` and `formatMarkdownTableCode()`
  in `src/lib/writers.js`; `test/generate.test.js`, "escapes
  Markdown-sensitive inline values", and `test/writers.test.js`, "protects
  code spans in dependency, entrypoint and report lists"). The JSON files are written
  with `JSON.stringify` and need no Markdown escaping.
- **Object lookups by untrusted keys are guarded.** Package names such as
  `constructor` are looked up with `hasOwn()` (`src/lib/fsUtils.js`;
  `test/writers.test.js`, "does not treat Object.prototype member names as
  declared packages").
- **Replacing the output directory is guarded.**
  `assertSafeCleanOutputDirectory()` allows replacement when the directory
  is named `docs-agent`, or ends in `-agent-docs` and contains only letters,
  digits, `.`, `_` and `-`, or starts with `agentdocmap-` directly inside the
  operating system's temporary directory. It always refuses the target root
  and its ancestors, the current working directory, home directories, drive
  roots, system directories and their descendants (`src/lib/outputGuard.js`,
  `test/outputGuard.test.js`). Home and working directories are protected
  only on exact matches; see
  [Known limits](#known-limits-and-trade-offs).
- **CI has read-only repository permissions** (`permissions: contents: read`
  in `.github/workflows/ci.yml`).

### Audit trail

AgentDocMap writes no log and no audit record. The trace of a run is the
packet itself:

- `generated.sourceCommit`, `sourceBranch` and `sourceDirty` in
  `agent-map.json` record which source state was read, unless
  `--source-metadata none` was used. `sourceDirty: null` means status could
  not be read or was disabled; `false` means Git reported no changes.
- `generated.atUtc` records the label of the run.
- `REPORT.md` records parse errors and low-confidence summaries, including
  the first recovered Babel error for each affected source file.

When a packet is committed, Git history is the audit trail of who changed it
and when.

## Build, packaging, versioning and deployment

- **No build step.** The source is plain ES modules (`"type": "module"` in
  `package.json`) and runs as checked out.
- **No published package.** `package.json` sets `"private": true`. The tool is
  used from a Git checkout with `npm ci`. `bin` maps the command
  `agentdocmap` to `src/cli.js`, which `npm link` makes available.
- **Node version.** `engines` requires `^22.18.0 || >=24.11.0`
  (`package.json`). CI uses 22.18.0 (`.github/workflows/ci.yml`).
- **Dependency pinning.** `package-lock.json` pins the tree. `overrides` in
  `package.json` raises eight transitive dependencies of `jsdoc` and
  `@babel/parser` to newer major versions.
- **Versioning.** The version is the `version` field in `package.json`,
  currently 0.1.2. The repository has no changelog file and no release
  workflow. Consumers pin a Git commit instead of a version number
  (see [OpenDocViewer](#opendocviewer-dependent-repository)).
- **Output schema version.** `schemaVersion` in `agent-map.json` is
  independent of the package version.
- **Deployment.** There is nothing to deploy. A consumer "installs" the tool
  by checking out a revision and running `npm ci`.
- **CI.** `.github/workflows/ci.yml` runs on every push, on pull requests and
  on manual dispatch. It runs `npm ci` and `npm run validate`.
- **Committed example.** `examples/opendocviewer-agent-docs/` is generated
  output that is committed on purpose as a calibration snapshot
  (`CONTRIBUTING.md`, "Generated Example Packet").

## Operations

AgentDocMap is run on demand. There is no service to monitor.

- **Logs.** Success prints two lines on standard output. Failure prints the
  error message on standard error and sets exit code 1 (`main().catch()` in
  `src/cli.js`). There is no log file and no verbosity option.
- **Health.** The health check of a run is its exit code plus `REPORT.md`
  and the `stats` block in `agent-map.json`. `stats.parseErrorCount` and
  `stats.lowConfidenceSummaryCount` show how much of the packet is weak.
- **Upgrade.** Check out the wanted revision and run `npm ci`. Then
  regenerate every committed packet, because generator changes can change
  output.
- **Backup.** Nothing to back up. A packet can always be regenerated from the
  same source revision and the same AgentDocMap revision.
- **Tests.** `npm test` runs `node --test test/*.test.js`: end-to-end
  generation against `test/fixture-project/` (`test/generate.test.js`),
  writer output (`test/writers.test.js`), secret safety
  (`test/secretSafety.test.js`), the output guard
  (`test/outputGuard.test.js`), concurrency (`test/concurrency.test.js`), the JSDoc
  fallback without `jsdoc.json` (`test/jsdocDoclets.test.js`) and CLI argument
  parsing (`test/cli.test.js`), and unavailable Git status (`test/gitInfo.test.js`).

Known failure modes:

| Symptom | Cause | Where |
| --- | --- | --- |
| `JSDoc is not installed. Run npm install in the AgentDocMap repository.` | `node_modules/jsdoc/jsdoc.js` is missing in the AgentDocMap checkout. | `src/lib/jsdocDoclets.js` |
| `JSDoc failed with exit code <n>.` followed by JSDoc's own output | Invalid `jsdoc.json` or a failing plugin. When there is no `jsdoc.json` and neither `src` nor `server` exists, no doclets are collected instead of failing. | `src/lib/jsdocDoclets.js` |
| `Unable to parse JSDoc JSON output` | JSDoc printed something other than JSON, for example a plugin writing to standard output. | `src/lib/jsdocDoclets.js` |
| A buffer error from the JSDoc child process | JSDoc output exceeded 80 MiB. | `maxBuffer` in `src/lib/jsdocDoclets.js` |
| `Refusing to clean unsafe AgentDocMap output directory` | The `--out` name is not on the allow list. Rename it or use `--no-clean`. | `src/lib/outputGuard.js` |
| `Refusing to clean AgentDocMap output directory because it overlaps the target repository root` | `--out` is the target root or one of its ancestors. | `src/lib/outputGuard.js` |
| A JSON syntax error at start | The target's `package.json` or `jsdoc.json` is not valid JSON. | `readJsonIfExists()` in `src/lib/fsUtils.js` |
| ``No source files found in target ... refusing to write an empty packet`` | No include entry matched a scanned file. Check `source.include` in the target's `jsdoc.json`; the warning names the unreadable entry and an existing packet is left untouched. | `src/index.js`, `src/lib/fileInventory.js` |
| A sharing violation while replacing a packet on Windows | Close the program holding the directory or file open and run generation again. If the error names a retained backup, restore it to the output path after releasing the handle. | `writeAgentDocs()` in `src/lib/writers.js` |

## Known limits and trade-offs

The repository has no architecture decision records. The reasoning that
exists is in [ITERATION_LOG.md](ITERATION_LOG.md), which is cited where it
applies.

Deliberate trade-offs:

- **Existing JSDoc only.** Target comments are never rewritten and no custom
  tags are required, so the packet is only as good as the comments. The
  confidence fields make weak summaries visible instead of hiding them
  (ITERATION_LOG.md, iteration 8).
- **Aggressive doclet filtering.** Undocumented doclets are dropped to keep
  the packet small. For OpenDocViewer this reduced 16,473 raw doclets to
  1,266 at the time (ITERATION_LOG.md, iterations 1 and 2).
- **Stable metadata over traceability.** `--source-metadata none` removes the
  commit hash so a packet committed into its own repository does not change
  on every commit (ITERATION_LOG.md, iteration 7).
- **Rough token estimate.** One token per four characters is an approximation
  used only to spot growth (`estimateTokenCount()` in `src/lib/writers.js`).
- **Name-based heuristics.** Entrypoints, roles and risk patterns are found by
  file name, path and regular expression (`src/lib/projectSignals.js`,
  `detectRoles()` and `RISK_PATTERNS` in `src/lib/sourceAnalyzer.js`). They
  are navigation hints, not analysis. A risk pattern also matches inside
  comments and strings.
- **Redaction is pattern-based.** `redactScript()` covers package scripts
  and version strings in `dependencies` and `devDependencies`, including
  HTTP(S) URLs with embedded credentials. Secrets written in source comments
  or JSDoc text are not detected. Only the complete unquoted value `through`
  is exempted so that `PASS=through` stays legible (`SAFE_UNQUOTED_VALUE`);
  values such as `PASS=through-xyz` are masked.
  Review a packet before publishing it (`SECURITY.md`).

Limits that follow from the code:

- **The module layout assumes `src/` and `server/`.** `moduleKeyForPath()`
  and the `server/` bonus in `scoreFile()` are tuned to that layout. Other
  top-level folders become one module each.
- **Local import resolution is limited.** Only relative specifiers are
  local. Path aliases, `package.json` `imports` and `exports` maps, and
  `index.mjs` or `index.cjs` folders are not resolved
  (`resolveLocalImport()` in `src/lib/mapBuilder.js`). An alias import is
  counted as a package import.
- **CommonJS `require()` is not tracked.** Only `import` declarations and
  `import()` with a constant specifier are recorded
  (`src/lib/sourceAnalyzer.js`). Files are always parsed as modules
  (`sourceType: 'module'`).
- **Without a `jsdoc.json`, JSDoc scans the same default directories as the inventory.**
  The inventory scans `src` and `server` recursively, and JSDoc is started with
  `-X -r` plus whichever of the `src` and `server` directories exist,
  so files in subfolders and under `server/` get symbols too (`src/lib/jsdocDoclets.js`).
  When neither directory exists, no doclets are collected instead of failing.
  Covered by `test/jsdocDoclets.test.js`.
- **Doclets are filtered after JSDoc reads them.** JSDoc selects its own
  files from `jsdoc.json` and reads them from disk before any AgentDocMap
  filter applies. A documented file inside a directory that the inventory
  skips as sensitive, for example `src/secrets/a.js`, is still read, but its
  doclets are dropped from the packet by `isSensitiveDocletPath()`, so neither
  its symbols nor a placeholder file record appear. Covered by
  `test/secretSafety.test.js` ("drops doclets from sensitive directories").
- **Code spans normalize target text.** `formatMarkdownCode()` collapses
  whitespace and chooses a backtick fence longer than any run in the value,
  including dependency, import hub and report lists. `BUDGET.md` prints
  generated output paths already restricted by `safeFileName()`.
- **Include containment is lexical.** `collectSourceFiles()` rejects an
  include that resolves outside the target before analysis or JSDoc runs.
  This does not resolve filesystem aliases or sandbox JSDoc plugins.
- **The output guard combines names and path checks.** Output needs an
  allowed name, must not be the target root or its ancestor, and must not
  equal a protected home, working directory or filesystem root. System
  directories and all their descendants are refused. Named outputs below
  a home directory remain allowed. Windows user-data directories are also
  protected, except for allowed outputs beneath the OS temp directory inside
  them. These checks are lexical; the temporary
  directory comes from `os.tmpdir()`, which follows `TMPDIR`, `TMP` or `TEMP`.
- **Git reads non-overridden target configuration.** See
  [Git (child process contract)](#git-child-process-contract): AgentDocMap
  disables `core.fsmonitor` and optional locks, and a failed status call
  reports `sourceDirty: null`.
- **Recovered syntax errors are reported, not fatal.** `@babel/parser` runs
  with `errorRecovery: true`. `analyzeFile()` stores the first entry from
  `ast.errors` in `parseError` and continues its best-effort AST analysis, so
  the file contributes to `stats.parseErrorCount` and appears in `REPORT.md`.
- **Child processes are hidden on Windows.** JSDoc's `spawnSync` and Git's
  `execFile` calls set `windowsHide: true`, following `AGENTS.md`.
- **Clean-mode swaps use two directory renames.** Readers can see a brief
  gap, and an interrupted process can leave the packet in
  `.agentdocmap-backup-*/previous` and a stale `.agentdocmap-lock-*` directory
  beside the destination. With all writers stopped, move the saved packet
  back if the destination is missing and remove the stale lock. A persistent
  filesystem error during rollback can also leave a backup at the path
  reported in the error. If backup removal fails after publishing, the new
  packet stays in place and the error identifies the backup cleanup failure.
- **Concurrent clean-mode runs stage independently.** A run can fail if
  another run holds the destination's swap lock. Concurrent in-place
  writes with `--no-clean` can interleave.
- **Sequential and in memory.** Files are parsed one at a time and the whole
  map and every output are held in memory before writing
  (`analyzeSources()`, `writeAgentDocs()`). JSDoc blocks the event loop while
  it runs (`spawnSync`).
- **The committed example can be stale.** `examples/opendocviewer-agent-docs/`
  is regenerated when generator behaviour changes, not when OpenDocViewer
  changes (`CONTRIBUTING.md`).

## Unverified statements

- The OpenDocViewer statements were checked against a checkout of that
  repository on the day this document was written. Later changes there are
  not tracked here.
- That GitHub Actions actually runs `.github/workflows/ci.yml` successfully
  was not checked; only the workflow file was read.
- The exact error text when JSDoc output exceeds 80 MiB was not reproduced.
