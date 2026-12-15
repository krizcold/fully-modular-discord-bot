# The touched-line mutation gate (L5)

Documentation/process/VERIFY.md section 2, L5: every job runs mutation on the lines it touched before review, and ends
with zero surviving mutants or each survivor justified in the notes. Stryker runs through its command runner, never its
vitest runner (on vitest 5 that runner silently skips every test inside a describe: stryker-js issue #6210), so the
active mutant travels in `__STRYKER_ACTIVE_MUTANT__` and reaches child processes too [A2].

| File | What it does |
|---|---|
| touched.mjs | the gate: finds the touched lines, runs the passes, writes the report; exit 0 PASS, 1 FAIL, 2 NO RESULT |
| ranges.mjs | (library) the files git names as changed, their changed lines from the gate's own line diff, and how far each widens; unit/mutationRanges.test.ts |
| verdict.mjs | (library) when a run counts as a kill, which mutants go to which pass, the verdict; unit/mutationVerdict.test.ts |
| runner.mjs | the command every pass runs inside Stryker's sandbox; unit/mutationRunner.test.ts |
| unhandled.mjs | (vitest reporter) the unhandled errors of a run with no mutant, each with its test file, which vitest's JSON report leaves out ("A run with no mutant that fails beside other files"); unit/mutationRunner.test.ts and a probe on vitest 5.0.3 |
| control.mjs | (library) the time checks: Stryker's clock in pass B and in each b2 pass where a run timed out, and the run with no mutant after the reruns; unit/mutationRunner.test.ts |
| passes.mjs | (data) the Stryker options every pass shares, and each pass's own options and budget; unit/mutationRunner.test.ts |
| stryker.json | (data) empty on purpose: every pass names it as its config file, so Stryker never reads one it finds in the bot root |
| keys.mjs | (library) how a file and a mutant are named across passes; unit/mutationRanges.test.ts |
| targets.mjs | (Stryker reporter) each pass's plan (plan.json) and each result of a mutant the pass is for as Stryker reports it (results.jsonl), which mutant ids a later pass runs tests for, and Stryker's own time for each run with no mutant; unit/mutationRunner.test.ts, unit/mutationResume.test.ts and the bite |
| resume.mjs | (library) reading what a run saved (run.json, lock.json, each stage's plan.json, results.jsonl, checks.json, checks.jsonl and done.json) and what a resume reads back and runs of each stage; unit/mutationResume.test.ts, and integration/mutationResumeGate.test.ts runs the gate on a stand-in for vitest, stops it and resumes it |
| reach.mjs | (library) which test files a mutant run takes, fast ones in pass A and integration and child ones in pass B: the records of the pass's run with no mutant read into each file's ids and whether it is unsure; unit/mutationCoverage.test.ts |
| ../helpers/mutationCoverage.ts, reachRecorder.cjs | the first setup file of the runs with no mutant that record reach (pass A's, for the fast tier, and pass B's, for the integration and child tiers), and the recorder it loads in each test file's process and, through NODE_OPTIONS, in each Node process under it: each mutant id at its first count, and each process started; unit/mutationCoverage.test.ts |
| survivors.mjs | (read-only tool) pass A's survivors so far, from a run's report dir and sandbox while the run goes on or after it died; unit/mutationSurvivors.test.ts |
| tree.mjs | (library) the fingerprint of the tree a run reads and of the packages it loads, taken before the plan and before the verdict; unit/mutationRanges.test.ts and the bite |
| ../helpers/time.mjs | the factor on the config's test and hook limits, a child step's default bound and the default bound of vi.waitFor and vi.waitUntil (helpers/setup.ts) (4 in a rerun alone and in every run with no mutant, 1 in a mutant's run in pass A or B; a limit a test, hook, step or wait sets itself is not scaled) |
| ../helpers/env.ts, setup.ts | what a test and its children keep of the environment, and the run's fast-check seed |
| ../helpers/forkGuard.cjs | a process started with an env of its own that lacks DATA_DIR throws (fork, spawn, exec, execFile, a Worker), in a test and in a child step |
| ../helpers/build.cjs | builds dist the way `npm run build` does, stamped and locked; pass B's buildCommand |
| ../helpers/child.ts | runs a child scenario (test/child/scenarios/) and checks what it loaded |
| ../helpers/endTree.mjs | ends a process and those it started: a child step past its bound |

## Running it

From the bot root, with Node 22.12 or newer (or SMDB_TEST_NODE set, as for `npm test`):

    npm run test:mutate -- [--base REF] [--mutate PATTERN]... [--concurrency N] [--keep]
    npm run test:mutate -- --resume test/mutation/reports/<run> [--concurrency N] [--keep]
    npm run test:mutate > l5.log; test $? -eq 0

- With no option it mutates the change from HEAD to the working tree: the job before it is committed. For a job already
  committed, pass `--base` the commit before it; `--base main` takes everything since the merge-base with main (a
  branch). A file new to src is taken whole: an untracked one, one added, and one moved in from outside src (or from a
  browser view, or from a name that is not code). A file renamed within src gates its changed lines only when git sees
  the rename: the new name is staged (`git add`, or `git add -N`) and the file is like enough to the old one for git's
  own measure (half its content, by default) to pair them. Otherwise it is a deletion and a new file, taken whole: a
  move whose new name is not staged (a plain `mv`, an editor's rename), or one that changed most of the file. A file
  only taken out of the index (`git rm --cached`, kept on disk and not ignored) is diffed against the base as a changed
  one; one git ignores is out of the tree, so it is a deletion. A name that leads through a link (a link in src, a file
  under a junction) is not mutated, and is named (below): a file is mutated under its own name only, when git lists it
  changed. Two changed names git lists for one file that differ only in case (on a disk that does not tell case apart)
  are mutated and gated as one diff of all their changed lines would be.
- `--mutate src/x.ts:10-20` (a file in the bot root that exists and that a diff would mutate, or such a file and lines,
  repeatable; never a glob, never columns, never the suite's own files) skips git's diff (git still lists the tree, which
  is what a sandbox holds); every mutant it makes gates. A file git neither tracks nor would add (one it ignores, or one
  inside a submodule or an untracked repository) is refused: no sandbox holds it. The file is taken under the name it has on disk, from the bot root with
  forward slashes (its case, and its path once links are resolved), however it was spelled: `./`, `..`, and on Windows
  backslashes or another case. A file in a diff is matched by that name too, for Stryker matches the names on disk.
  Either way the name must be one Stryker reads as itself (ranges.mjs strykerTakes: no glob magic in it, and its whole
  path matches itself as Stryker matches it), so `( ) ! + @` in a name are taken unless they make an extglob such as
  `+(x)` or `@(x)`, and `[id].ts` or `a{1,2}.ts` is not.
- `--concurrency N` sets pass A's parallel runs (default: half the cores): up to N test commands at once, and two at
  N = 1, since Stryker hands the type checker's slot to a test runner once checking ends. Pass B runs one at a time,
  as the reruns do: Stryker builds each run's budget from the pass's run with no mutant, made alone, and a hang in
  pass B counts against its mutant with no rerun to clear it, so the runs it judges are made the same way.
- `--resume DIR` continues a run that stopped (a crash, a reboot, a kill) in its own report dir, on the tree, scope
  and seed it saved there, with the Node and the stand-in for vitest it ran on: see "Stopping and resuming" below.
  `--base` and `--mutate` cannot be given with it (a usage
  error), since the scope is the stopped run's; `--concurrency` and `--keep` can.
- `--keep` keeps the sandboxes in `.stryker-tmp/` for a look after the run. Without it every sandbox is removed, a
  failed pass's too, unless the run is interrupted: Stryker then exits at once and leaves that pass's sandbox (and,
  in pass A, `.stryker-tmp/tsconfig.l5-<pid>.json`), which is safe to delete (its node_modules are links, which a
  delete removes and does not follow) and which no later run reads. A signal or kill that reaches the gate's process
  alone (`kill <pid>`, `taskkill /F` without `/T`) also leaves the test commands it was running going, with nothing to
  bound them: as many as pass A runs at once (above), each a runner.mjs and the vitest under
  it. End each of those trees: find them by `runner.mjs` in their command line (on Windows the shell above each is
  already gone, and ending a runner.mjs ends the Node processes under it). A runner.mjs that runs sets of test files
  with no mutant (`alone-a/`, `alone-a2/`) is the exception: it ends its vitest and itself within a second of the
  gate's end, and adds no line for that set. On POSIX, when the gate relaunched itself
  under SMDB_TEST_NODE (two touched.mjs processes are listed), a kill of the first alone leaves the relaunched one
  going on to its next passes: end it first (on Windows it ends with the first). Ctrl-C in the gate's terminal
  reaches all of it. Test runs can leave throwaway dirs in the OS temp dir, `smdb-test-*` (a test file's data root)
  and `smdb-child-*` (a child test's), whenever their cleanup does not run or fails (a file that fails at load or in
  an afterAll hook, a hook timeout included; a file whose every test is skipped, as by a `-t` filter; a process
  killed; a dir still held); such dirs are safe to delete once no test runs.
- The gate fingerprints every file git tracks or would add (below), so its output goes to a file git ignores (`l5.log`
  above, under the root's `*.log`) or one outside the checkout: a file in the tree that the run writes to changes
  during the run, which ends it NO RESULT.
- Exit 0 is PASS, 1 FAIL, 2 NO RESULT (nothing was tested, the tree changed during the run, or the gate stopped: the
  report says which; or, with no report, a resume was refused (below, "Stopping and resuming"), the test packages are missing (`npm run test:install`) or test/node_modules
  is a link (below), the checkout's path
  does not match itself read as a glob, as Stryker reads it (a `[ ]` class, a `{ }` with a comma or a range, an extglob
  such as `+( )`, or one minimatch cannot read: Stryker then matches no file to mutate), the checkout's path, as given
  or as its real path, holds the text node_modules anywhere (vitest's related runs drop every import under such a path,
  so no fast or integration test would meet a mutant), .stryker-tmp
  could not be made, git could not list the tree,
  or the report itself could not be written; every `Verdict:` line goes to
  stdout, and the gate exits only once stdout has taken the whole report) or a usage error. A mutant id left in the shell (`__STRYKER_ACTIVE_MUTANT__`)
  is ignored. Any other code means the run was interrupted. Trust 0 and 1 only after the report's `Verdict:` line: a process
  killed on Windows exits 1 too.

Pass A needs nothing running. Pass B runs the integration tests that import the mutated files, so it needs Docker when
there are any. git only names the files that changed, over the whole repo (a rename found by git's own measure, with no
limit on how many files it compares), and gives each one's text at the base; the gate finds the changed lines itself, a
shortest line diff of the two texts, so no git setting, attribute or variable moves them (unit/mutationRanges.test.ts
runs it under a hostile config). git does not look at every file (below), so the gate checks every tracked file git
does not name by its content.

## What it mutates

- Each changed line widens to the statement it sits in, taken whole even when a block-bodied callback sits inside, so
  every mutant of a changed operator, condition or call exists. Stryker makes a mutant only when one range holds all of
  it. A line wholly inside a body (a callback's included) widens within that body.
- The headers of compound statements and declarations (an `if`, `for`, `while` or `switch` header, a `catch`, a
  `case` or `default` label, the signature of a function declaration, or of a method, constructor or accessor of a
  class declaration, a class header) widen to that header only, never to the body: a case clause's statements are its
  body, braces or not. Any other line holding the start or end of a callback or a body (a route's
  `router.get('/x', async (req, res) => {`, a `});`, a property whose value is an arrow with a body, a method of an
  object or of a class expression) takes its whole statement: the body runs as context, and its emptying, which
  touches the line, gates.
- A changed line that holds no token (blank, or a comment only; a blank line inside a multi-line template holds one)
  changes no code: it widens to itself only and gates nothing, so a comment edited inside an object or a call brings in
  none of its mutants. It still joins the ranges on either side of it, so a new function whose body holds a blank line
  is made whole. A file where only such lines changed, and no code was taken out, is not mutated (below); a line of
  code made a comment or a blank line is code taken out (below). Such a line can still change the code of unchanged
  lines (a `/*` or `*/` on it), and so can a line of code (a backtick, a string's line continuation, a JSX tag): see
  "Only the lines" below.
- **Gating** mutants touch a changed line that holds code (a token, brackets and separators included). Some that touch one are not made: one that touches it only through a block
  holding the line (the emptying of that block, or the whole callback around it), the emptying of the body of a
  compound statement or declaration (above), or of a bare block, that only begins or ends on the changed line: its
  header or its closing brace, and the false condition Stryker gives a `for` with no condition, which spans the whole
  loop: it is made only where one range holds the whole loop (a loop on one line, one whose every line changed, one
  inside a statement taken whole), and then gates as any mutant does. A reviewer checks a changed header of a longer
  loop: the no-mutant list below names it when it has no mutant of its own, and the structure list when it holds the
  body's `{`; one with a mutant of its own (`for (let i = 0; ; i++)`) and no `{` is named in neither. The emptying of
  a case clause spans the clause, so it is made the same way: only where one range holds the whole clause (a clause
  on one line, one whose every line changed, as a clause a job adds, one inside a statement a changed line takes
  whole, or a changed line that takes whole a label or a statement, neither a block nor a compound statement, that
  starts on the label line and ends the clause), and then gates as any mutant does; otherwise a changed label widens
  to the label only and a body line to its statement within the clause, and neither makes it. A changed label is in
  the structure list, and in the no-mutant list too when no mutant lies wholly on its line (`case 1:` alone, not
  `case 1: return 1;`). Each of these exceptions holds outside a statement a changed line takes whole: there one range
  holds everything inside it. A block wholly made of
  changed lines is made, and so is every other body's emptying. unit/mutationRanges.test.ts holds this rule to
  Stryker's own instrumenter, line by line, both what is made and what is not, on made-up shapes and on two real files.
- The other mutants in the widened ranges are **context**: they run in pass A and are listed, but never fail the gate.
- What was taken out has no line left to mutate, and the lines beside it are mutated only where a changed line widens
  to them. The report names each place where lines of code (a token on them) were taken out with fewer or none put
  back (a pure deletion, a line deleted beside an edited one, one made a comment or a blank line, an unchanged one that
  a change on another line left with fewer tokens, a block taken away with its body re-indented), so a reviewer checks the code around each; a line of code replaced one for one by code, or a
  block taken away where as many or more lines of code are put back, shows only as changed lines. A job that only
  takes code out makes no mutant: the gate names the places and ends NO RESULT, with no pass run.
- Lines added in one place, or only taken out, count also over each unchanged line beside them that repeats one of
  them, and on through each further one that does (an `if` block added after an equal one counts in both places, an
  edited line beside it or not): every place their first or last lines, or the whole run, could slide to passes only
  such lines. This can gate an unchanged line no shortest diff changes. The window starts from the pieces the diff
  makes, though: with another change in the same file, the diff can split a run added or taken out in one place into
  several pieces, and then which of its copies count is again the diff's choice: a line the job added can go unmutated,
  and be named nowhere, while an unchanged copy of it gates. So is it where repeated lines are spread among other
  changes.
- Only the lines the diff changed count, and the unchanged ones whose code changed: an unchanged line holds the same
  text in both, so its code is the kinds of the tokens on it (a comment holds none, a template's parts are one kind),
  read in both texts, in order. When they differ, whatever on another line made them (for example a comment, a
  string, a template or JSX text opened or closed over all or part of it, or a regex read as a division, a type as a
  value), the line counts as changed if it holds code after (it widens and gates), and as a place where code was
  taken out if it holds fewer tokens. A change can also
  move an unchanged line into or out of a block (a bracket,
  an `else`, a `finally` or a `case` moved past it, a header put around it, an if's two bodies swapped): that line is
  not gated, so its mutants run as context at most. The changed lines that make such a move are named under their own
  heading, mutants of their own or not: a line of brackets and separators only, one holding a brace of a block (a
  header's `{`, a closer with code of its own such as `} while (x);` or `}).catch(log);`), and one holding an `else`,
  `case`, `default` (in a switch), `catch` or `finally`, so a reviewer checks the lines beside each; a block taken
  away (its header and bracket deleted) is named with the places code was taken out when fewer lines of code are put
  back there. Not named: a block taken away where as many or more lines of code are put back, a line moved into or
  out of a braceless body (an `if (x)` with no brace put above a line, or lines swapped below one), and a changed
  line whose first or last token comes to join an unchanged line beside it into one statement, or stops doing so,
  so that line joins in or splits out with the same token kinds: an ending `;` gained, lost or made a `,`; an
  operator, comma, dot, `?`, `:` or `=>` gained or lost at its end; a dot, an operator, `(`, `[` or a backtick gained
  or lost at its start after a line with no `;` (a joined line that then reads a regex as a division is marked, as
  above). A reviewer reads each changed braceless header, and both ends of every changed line, for these.
- git does not look at every file: not at one its index marks assume-unchanged or skip-worktree (core.ignoreStat marks
  every file it adds), not at one a file-system monitor says is unchanged, and not at one whose cached size and time
  (and, on Windows, creation time) still hold, so a same-size edit whose time was set back shows in no diff. So the
  gate checks every tracked file git does not name by its content: it hashes the file with git's filters, and names it
  changed when that differs from git's index and its lines differ from the base's (the index can hold an edit staged
  and then undone, and the hash reads no index, so a blob that holds CRLF under text=auto hashes as LF: either differs
  with nothing changed); and it names one that is gone as
  deleted, unless skip-worktree left it out (a sparse checkout) or the base never held it (a new file staged, then
  taken off the disk).
- Not mutated, and named in the report with the reason (a changed file is judged by git's name and by its name on disk,
  which differ after a rename by case outside git: adding such a rename keeps git's old case, git mv records the new
  one): files outside src (the root scripts, updaters/, tests, docs and
  images), files that are not code (code is `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.cjs` and `.mjs`), declaration files
  (`.d.ts`, `.d.mts`, `.d.cts`), the browser views under src/webui/public (copied into dist, never
  compiled, and no test loads them yet), a file under a node_modules dir in src (git ignores such a dir, but a file there is in the tree whenever the index
  holds it: added with -f, moved in with git mv, tracked before the rule, or let in by a deeper .gitignore that lifts
  it; Stryker links such a dir into a sandbox and never copies it), a file whose path only holds the text node_modules
  (`src/node_modules_paths.ts`; vitest's related runs drop every import whose path holds it, so no fast or integration
  test would reach its mutants; rename it), a file deleted or moved out of src,
  an untracked git repository (git lists
  none of its files, and none is copied into a sandbox) or a git submodule under src, a file whose name Stryker would read as a glob (`[id].ts`,
  `a{1,2}.ts`; rename it), a name that leads through a link, as the disk tells it (a link in src, one that differs
  from its file only in case included, a file under a junction, one out of the bot root: a file is mutated under its
  own name only, when git lists it changed, for Stryker's copy does not follow a link to a directory, and a copy made
  through a link to a file is not the file the tests import; `--mutate` takes the file a link leads to under its own
  name when the tree lists it so, and refuses one it does not, such as one out of the bot root),
  a change that leaves no code changed (a rename git sees, a mode change, line endings only, only blank lines or
  comments, a file only taken out of the index), and a
  file that holds a line break Stryker counts and the gate does not (a lone CR, U+2028 or U+2029), whose lines the two
  would number differently; `--mutate` refuses such a file.
- Never mutated, on any machine, and named: a file whose code names the DATA_DIR variable, or holds as a string or as
  the head of a template the `'/data'` root or a path under it (`'/data/global'`, `` `/data/${x}` ``;
  src/utils/dataRoot.ts today, under any name) or the image's `'/app'` root or a path under it (`'/app/build'`,
  `` `/app/${x}` ``: the module path helpers, the snapshot and update code and src/index.ts today), in any case and
  with either slash (Windows reads `/Data`, `\data` and `data_dir` as the same), in every file: a route path that
  reads like a path under `/data` counts too, so src/webui/routes/config.ts, whose data routes are `'/data/get'` and
  the like, is named and never mutated (a route path of another shape would let it be). The rule reads one file at a
  time: a root built at run time (`path.join('/', 'data')`), or
  a check that takes the variable's name or a fixed root from another file (an imported constant, a function that
  returns a root it does not choose), is not seen, so the check that picks a root and the root it picks stay in one
  file (the module path helpers return a root their own check chose). unit/mutationRanges.test.ts runs the gate's
  planner on every file in src that git tracks or would add, pins the files it names for this rule (these six today)
  and fails when that list changes, so one that a split leaves holding neither the name nor a root, whatever took
  them (a constants file, an enum, a JSON file), is looked at, and so is a file the gate would mutate that gains a
  fixed path (route it through src/utils/dataRoot.ts). A file the gate never mutates (a browser view, a declaration or
  JSON file, one under a node_modules dir) is not pinned, and a check that takes its root from such a file falls under
  what follows. Not seen: a check, written new or moved out of one of these files, in a file the rule never named, that
  takes its root or the name from another file (one of these included). A mutant of a file
  the rule names (the DATA_DIR check made false, the
  image's marker taken as found, the fallback chosen) sends the tests to such a root, on a developer's machine a real
  data root (on Windows at the root of the drive of the process's cwd: the checkout's for a test, the temp dir's for a
  child step, so `D:\app` or `C:\data` for a checkout on D: with TEMP on C:) and anywhere else one the run would make
  outside the sandbox. `--mutate` refuses a file the rule names, and each pass's run with no mutant, which comes
  before any mutant's, checks the files as that pass copied them, so a file that gains such code after the plan stops
  the pass (NO RESULT, naming it), as does one it cannot read.
- A changed line of code that no mutant lies wholly on, in a diff, an untracked file or a `--mutate` pattern, is named
  in the report: L5 says nothing about it. A mutant that spans several lines (emptying a body, an object or an array,
  flipping a condition split over lines, a chained call) counts for none of them, since it says nothing about each
  line it spans; a mutant on one line counts for that whole line, as Stryker counts it. So types, imports, signatures,
  a bare `await f();`, an `else`, `try`, `finally` or `do` line, and every line of a multi-line object, array, arrow
  body, call or condition with no mutant of its own land in the list. A file taken whole names the same lines as each
  of its lines changed alone. The list can name a line some mutant reaches; it never leaves out a line of code the
  diff marks changed that no mutant lies on (a line the job added can still go unmarked, as the window's limit above
  says). A line of brackets and separators only is left out of this list (the one place it is not counted as code): what was taken out of it (`}, 100);`
  made `});`), like a pure deletion, is not mutated, and a changed one in a diff is named under its own heading. A
  deleted file is named too. A `--mutate` pattern that
  made no mutant is named on its own, beside other patterns on the same file.

## The passes

1. **Pass A, in-process.** Stryker instruments the ranges in a sandbox copy of the repo that holds the files the gate
   fingerprints and nothing else: the tracked files and the untracked ones git does not ignore, those under a
   node_modules dir aside, which Stryker links instead (ranges.mjs sandboxPatterns gives Stryker a pattern that leaves
   everything out, then lets each of those files back in). So
   git's ignored files (`.env`, the data dirs, dist), the files of an untracked git repository or a submodule (git
   lists only its dir, which lets nothing in; code that needs them fails there, NO RESULT) and any file made after the
   gate started stay out of every sandbox. Stryker's copy does not follow a link to a directory either: the files git
   lists under a junction in the tree (Windows) stay out (the plan names them as links and mutates none), and a tracked
   link to a directory (POSIX) fails the copy, so code that reaches files through such a link fails there too (NO
   RESULT). A name Stryker would read as a glob even when escaped (on POSIX, one holding
   a backslash and a brace) stops the gate with NO RESULT, since the sandbox would lack it. Stryker matches names with
   no regard to case, so on a disk that tells case apart, a file whose path differs from a listed one's only in case
   is copied too. Stryker also walks every dir of the checkout, ignored ones too, for node_modules to link:
   a dir the user cannot read (a data dir a container made as root) stops the pass. The TypeScript checker turns type-invalid mutants
   into CompileError. It compiles the checkout, not the sandbox, so it is given a tsconfig that extends the root's and
   lists the tree's files only (ranges.mjs treeTsconfig), so a file git ignores (a module cloned into src) is not
   judged for being in src. TypeScript still follows a tree file's imports and references (a type-only one included),
   so when the checker would judge a file outside the tree, the gate stops before pass A with NO RESULT and names it
   (ranges.mjs beyondTree): a mutant that broke only that file would count as killed with no test run. A file under a
   node_modules dir, wherever that dir is, is a package and never named; only the root's install and test/'s
   TypeScript are held (below). The way on: make the tree's file stop importing or referencing it, or add it to the
   tree if it belongs there. What the checker reads is held to the root lockfile, which the build that ships installs
   (npm ci in the image and in CI): it runs test/'s installed TypeScript, which must be the lockfile's, and reads the
   packages installed at the root (another checkout's, when the root node_modules is a link), whose record npm keeps
   there (`node_modules/.package-lock.json`): that record must hold the lockfile's packages and no other (an optional one
   may be absent), each at its version with the content the lockfile names (its integrity; a git dependency, which
   has none, its resolved commit). When test/'s TypeScript or that record differs, the gate stops before pass A too,
   with NO RESULT naming the first difference (ranges.mjs checkerDiffers): a mutant the checker rejects and the
   shipped build accepts would count as killed with no test run. Of the @types it takes with no import, the checker
   takes the root's node_modules' only, as the image's build does, not a node_modules' above the checkout, unless the
   root's tsconfig sets typeRoots of its own. The way on is to pin test/package.json and its lockfile to the root
   lockfile's TypeScript and run `npm run test:install` in a checkout whose test/node_modules is a dir of its own, or
   to run `npm ci --install-strategy=hoisted --include=dev` at the root of one whose node_modules is. While either
   dir is a link, remove the link itself first, never what it names, from the bot root: `node -e
   "require('fs').rmSync('test/node_modules')"` for test/'s, `node -e "require('fs').rmSync('node_modules')"` for
   the root's (each refuses a real dir; a shell's `rm -rf` given the link with a trailing slash empties the dir it
   names instead). Any npm command that changes packages run through a link, the pin's npm install included, writes
   the other checkout's install. The gate reads npm's default layout with the dev packages, whatever a config or
   `NODE_ENV=production` sets: a linked install (`install-strategy=linked`) records links, not versions, and one
   that omits dev packages lacks them, so either always stops. Not seen: a package placed at the root, or a
   package's files changed, after npm recorded its install (by hand, by another tool, or by an `npm rebuild`, which
   never rewrites the record), since the gate reads no package's own files; any node_modules other than the root's
   install that TypeScript reads (a mutant only its declarations reject counts as killed): one
   inside the checkout (made by hand in src, which TypeScript takes before the root's for a file below it, and which
   an image built from a clean checkout never has while git does not track it; a tracked one ships in that image
   too, so there the checker agrees with it), and one above the checkout or above the dir the root's
   node_modules links to (in bt1 or hf1, above the main checkout; a stray install in a home dir), which an import or a
   reference the root's install does not satisfy reaches, a `@typescript/lib-*` replacement included, and which the
   image's build never has; and what the image compiles that
   the checker does not. The image builds with tsconfigprod.json (only `.ts` roots, under build/) and puts updaters/updater_local (the published image) or
   updaters/updater_managed (the manager's builds) in place of src/updater, while the checker judges the tree's
   program, whose src/updater is the managed copy. So a type error only the managed updater's types give (its
   UpdateStatus requires `mode`), or one only in a `.tsx`, `.mts` or `.cts` root that no `.ts` file imports, counts as
   killed, though the published image accepts the mutant. dist and pass B's build compile with the root's install too,
   but no mutant meets their type judgment. A unit test holds the two lockfiles to one TypeScript and runs this check
   on the bot root, so npm test fails too wherever npm's record of the root install (a shared one, through a link,
   included) differs from the root lockfile. A gating mutant whose only type error is an unused `@ts-expect-error`
   (TS2578) type-checks, so it meets pass A's tests again with no checker (`a-unchecked/`), and that run is its pass
   A: from there it goes on like any other mutant. Each run takes the tests `vitest related <mutated files>` finds on the fast tier, with one worker: every pass
   and rerun, and each run with no mutant, is given every file the gate mutates, and pass A gives Stryker those files
   only (each file a target can gate in: not a changed file it does not mutate, nor one where code was only taken out
   or only comments changed), and where it runs related tests (pass A, its run with no checker, a2 and the run after
   it, pass B's integration tier) only tests that import one of them, directly or through other files, run: by an ES
   import or an `import()` of a written-out name. A test that reaches them any other way does not: through a file
   whose path holds the text node_modules (vitest drops that import), by any require,
   written out or computed (src's lazy requires), a file read or a child process. Of the related fast tests, a
   mutant's run in pass A and in its run with no checker takes the files that reached the mutant in that pass's run
   with no mutant and every file whose reach is unknown, and its a2 rerun the files that run took (below, "Which fast
   tests a mutant runs"); the runs with no mutant of pass A, A with no checker and a2 take every related fast file.
   Pass B's run with no mutant takes every related integration file and then the whole child tier, and a survivor's
   run there takes those of them that reached it in that run and every one whose reach is unknown (below, "Which
   tests a pass B mutant runs"); each b2 run takes only the one file that failed in pass B, and the run with no
   mutant after them every such file, together, one vitest run per tier. The mutated
   files go on vitest's command line relative to test/ (`vitest related`); a change of many hundreds of files can
   pass Windows' limit on a command line, and then the run's log says vitest could not start. A run of named test
   files (a mutant's run in pass A, a2 or B that takes some of them, b2, the run with no mutant after b2, and each file
   that killed in pass A run alone, below) gives vitest none on its command line: runner.mjs writes the list to `<id>-<tier>.include.json` in the pass's dir and names that file in
   SMDB_MUTATION_INCLUDE, and vitest.config.ts then sets that tier's include to exactly those paths, so no file whose
   path only holds a name runs, and no list is too long. The config takes the variable out of the env as it reads
   it, so a vitest a test starts runs as it would anywhere.
2. **Pass B, the rest, on pass A's gating survivors only.** The sandbox's dist is built from the instrumented src
   (build.cjs), then its run with no mutant runs `vitest related <mutated files>` on the integration tier and then
   the whole child tier, whose scenarios start real processes on that dist, and records what each file reached; each
   survivor's run takes the files of the two tiers that reached it, the unsure ones, or every one of them (below,
   "Which tests a pass B mutant runs"). A child sees the mutant through the env. Stryker makes every mutant a
   span holds, so a survivor that spans lines brings in the mutants nested inside it; in pass B and every rerun those
   run no test (targets.mjs gives the runner the ids the pass is for) and their results are dropped.
3. **Reruns alone.** Every run takes its tiers in turn (fast, then integration, then child), each in vitest's own
   order, never in one earlier runs chose (`--no-cache`: every sandbox links the one results cache in
   test/node_modules, which vitest would read to take a file that failed or ran long before first), and ends at its
   first failed test, or after the first tier that fails in another way (a file failing at load or in a hook). A run
   with no mutant other than a check of sets runs each tier to its end instead (below, "A run with no mutant that
   fails beside other files"). A
   rerun runs one
   mutant at a time and gives the config's
   limit for each test and hook, and a child scenario step's default bound, four times their time (a limit a test,
   hook or step sets itself is not scaled), and Stryker a larger budget for the whole run. Every run with no mutant
   (each pass's and each rerun pass's, and each check with no mutant: `alone-a/`, `alone-a2/`, `control-a2/`,
   `control-b2/`) gets the same four times, since a failure there stops the gate: a slow machine then stops it only
   when it is more than four times slower than the limits allow. A mutant's run in pass A or B keeps the config's limits, and a failure there that only a slow
   machine explains reruns here. The scale changes no test's speed, so Stryker's budget for each mutant run, built
   from the time of the pass's run with no mutant, is what it would be at scale 1.
   - A gating mutant that timed out in pass A (past Stryker's budget, or past the gate's own bound on a run of named
     files, below in "Which fast tests a mutant runs"), whose run there failed only on the machine's texts (below), or whose
     kill there came from a test file that also failed alone with no mutant, or from one pass A's run with no mutant
     failed in beside other files before it passed alone (below, "Which fast tests a mutant runs"), reruns
     with pass A's fast tests. It counts as killed when the rerun fails a test, whatever the failure says, or times out when run alone: a test or its beforeEach or afterEach hook past four times its limit, or past its own limit when it sets one (a beforeAll or
     afterAll hook's timeout is inconclusive, below), or the whole run past its budget, which is four times what its
     own test files take with no mutant, plus a minute. A rerun takes the files its run in pass A took (below), and
     its budget is built from what those files cost in a2's own run with no mutant, which runs alone at a2's time
     scale as each rerun does; the runner ends a rerun past it. The owner ruled on 2026-11-11 that a mutant that only
     slows its tests, without breaking one, counts as killed sooner than under a budget built from every related file,
     so a rerun is judged against its own files and not against the whole pass. A rerun of every related file, or one
     whose files have no cost there, has Stryker's budget, the same formula on a2's whole run with no mutant, since
     there is nothing smaller to build one from (below, "Which fast tests a mutant runs"). The budget fires first
     whenever those tests take under 15 seconds, so a mutant that only slows several tests, each within its own limit,
     by that much in all counts as killed; each confirmed timeout is listed with its replacement, to check. An a2
     result stands whatever ended the mutant's run in pass A. One that survives the rerun goes on to pass B.
   - In pass B, where containers and children can be slow or fail on their own, a hang never counts: a mutant that
     only hangs a test there is inconclusive, and so is one that hangs a test run before the one that would kill it
     (in the order above). A test that waits must bound its wait and fail, as a child scenario step
     does ("did not finish in N ms" is a failure, not a hang). A child test's own limit is fifteen steps' bounds, so in
     a test of up to fourteen steps a hung step fails by its bound first. Stryker's budget for a pass B run is twice
     its run with no mutant plus a minute. While that run takes under a minute, the budget is below vitest's limit on a
     hook, so a run that fails a test and then waits in an afterAll past the budget (a `pool.end()` held by a client
     still checked out) counts as a hang too; past a minute, vitest's limit can end the afterAll first, and the failed
     test counts as a kill. A beforeAll that waits is the same: while that run takes under a minute the budget ends
     it, a hang; past a minute, vitest's limit can end it first, failing its file with no test failed (inconclusive,
     unless a later file of its tier fails a test). Either way
     a hook must bound its waits as a test does (the suite's own afterAll hooks end their pools through
     helpers/endPool.ts).
   - A gating kill of pass B, or a run there that failed only on the machine's texts, reruns with the one test file
     that failed, alone (one rerun per such file), so no other file's order or hang can decide it. It counts only when
     that file fails for the mutant again, whatever the failure says; when the file passes alone, the mutant is
     inconclusive, not a survivor, since pass B stopped at that failure and its later tests never ran on it. Its Stryker
     budget is four times that file's own run with no mutant, plus an hour, plus Stryker's overhead, above anything
     vitest's own limits let the file take after its first failure, so a rerun that fails always leaves its report.
   - A timeout in pass B or in a b2 rerun counts against its mutant (hung, never a kill) with no run after it to
     clear it, so it stands on the budget Stryker built from that pass's own run with no mutant, made alone as each
     of the pass's runs is (both run one at a time). When a run there
     timed out, that pass's time is checked as the reruns' is below (Stryker's own time against the run's monotonic
     one): where the clock of Stryker's process stepped during that run, every budget there was wrong (a step back can
     make it negative), so the gate ends NO RESULT naming the pass rather than count its mutants hung, and it does
     the same where those times could not be read. Not seen otherwise: Stryker times by the wall clock, so a forward
     step, or a suspend on any system, during any pass's run with no mutant raises that pass's budget by up to
     `timeoutFactor` times the step, and the gate reads the clock only where a timeout counts: in B and b2 when a run
     there timed out, and after a2 when a rerun confirmed one. So a raised budget can let a mutant that only slows
     its tests finish and survive (FAIL) where a sound one would time it out and a2 count it killed, and a mutant that
     loops without yielding (vitest's own limit cannot fire in a blocked worker) holds its slot that long, so the run
     can take hours. A step past Node's timer limit (about six days in a2 or b2, twelve in A or B) times every run
     there out at once instead, as a step back does, which the checks above catch where it counts. None of these
     turns the verdict into a wrong PASS.
   - A mutant the gate never reran (it stopped first) is inconclusive, and so is a survivor of pass A that the stopped
     gate never ran through pass B, and a pass B kill that failed again alone in one b2 run while a later one stopped
     the gate before the run with no mutant after them.
4. **A run with no mutant after the reruns.** When a rerun counted a kill or a timeout, the same tests run once more
   with no mutant, the way the reruns ran them: a Stryker run of its own over the reruns' spans, in a fresh sandbox of
   the tree, with the same code made and none of it active (the tree's files only, git-ignored ones never, and pass
   B's dist built from that code), which ends after its run with no mutant (`dryRunOnly`). If they fail, the
   machine or a container went bad during the reruns, so what the reruns counted is inconclusive and the gate ends NO
   RESULT. When a rerun of pass A confirmed a timeout, the run must also fit in Stryker's budget for a rerun (four
   times the reruns' own run with no mutant, plus a minute, plus Stryker's overhead), by a monotonic clock, which no
   clock step moves, or the machine was as slow as the mutant seemed and the gate ends NO RESULT the same way. It takes
   every related file, so that is the budget built from its own files, whichever budget held each rerun. The
   budget is Stryker's own: its reporter leaves Stryker's time for the reruns' run with no mutant (dry-timing.json),
   and runner.mjs times that run by a monotonic clock (dry-ms.txt). Where the two disagree by more than a second plus
   a tenth of the run, the clock of Stryker's process stepped, so the budget is not what the reruns took (a step
   forward of days overflows Node's timer, which then holds each rerun to 1 ms), and the gate ends NO RESULT the same
   way (mutation/control.mjs). A step within that margin moves the budget by at most four times it. Its bound is
   above the largest budget a rerun can have (four times the longest run with no mutant Stryker allows the reruns,
   plus their time limit), times the number of files it runs, plus five minutes: 354 minutes after a2, which runs
   every related fast file in one run, and 120 per file plus five after b2, which runs every file that failed in
   pass B, each of which a b2 rerun took alone (passes.mjs controlBoundMinutes), so the budget, not the bound, judges
   its time.
   What it cannot see: a machine that was
   four times slower for one rerun only and well again by the end (a pass A rerun that timed out, or a pass B rerun
   whose child step ran past its bound), or, for a test, hook or step that sets its own limit, which is not scaled,
   one only as much slower as that limit allows (unit/nb10AfterDrainBound.test.ts sets some); nor what an earlier rerun,
   or the pass's own run with no mutant, left inside that pass's one sandbox (a file written under its test or src
   through a path a mutant made relative, a module a scenario put into its dist), which can fail a later rerun: its
   sandbox is fresh, so it holds none of it (no test or scenario writes there today).

The tree is fingerprinted (every file git tracks or would add, which is what each sandbox holds: size, time and
content) before the plan reads a file,
and again before the verdict: the plan reads the tree then, and each pass, and each run with no mutant after the
reruns, copies it as it is when it starts, so a tree that changed during the run (an edit, a formatter, another
session) ends NO RESULT, naming the files. The packages are not copied, so each run loads them as they are then:
Stryker links into each sandbox every node_modules under the root that is a dir, not a link, and a run reaches the
root's from the sandbox through the parent dirs when it is a link (a worktree sharing the main checkout's). The print
holds npm's hidden lockfile (`.package-lock.json`) of the two dirs the runs load, the root's node_modules (src's
packages) and test/node_modules (the suite's), read through a link to the dir it names; npm rewrites it at the end of
an install that changes the dir and npm ci removes it first, so an install during the run ends NO RESULT too.
test/node_modules must be a dir of the checkout's own: as a link Stryker would link none of the suite's packages, so
the gate stops at its start, before it loads a package through the link. Remove the link itself first, never what it
names (from the bot root, `node -e "require('fs').rmSync('test/node_modules')"`, which refuses a real dir), and only
then run `npm run test:install`: npm ci through the link empties the other checkout's test/node_modules. Not seen: an install still running when the
last print is taken, or one stopped before it finished (npm writes the record last); an `npm rebuild` (it never
rewrites the record); packages changed by any other tool; and packages in any other node_modules (a module's own, in
a clone under src), which Stryker links too.

A run Stryker counts as a kill is checked against vitest's report of it: it is a kill when a test itself failed, and a
timeout when every failing test (or its beforeEach or afterEach hook) timed out. In a pass's first run (A, its run
with no checker included, or B), a
failure that reads like the machine's proves nothing by itself, for the machine may cause it as well as the mutant:
refused or reset connections, a container that would not start, a database connection dropped, exhausted resources,
a file held or refused (EBUSY, EPERM, ENOTEMPTY or EACCES, as on Windows when a test removes its temp dir while a run
beside it or the indexer holds a file in it, or when code unlinks or renames onto a directory). When every failing test
failed so, or timed out beside such a failure, the mutant reruns alone (above), where the texts are not read: a failure
that repeats with the mutant alone, while the run with no mutant after the reruns passes, is the mutant's. The texts
are matched against the first line of each failure unless it is an AssertionError (a sync `expect` or `assert`; a failed
`.resolves`, `.rejects` or `expect.poll` begins `Error:` and is read like any error, which at most sends it to a rerun),
never against a stack or a child's stderr. So the list only spares reruns, and need not be complete. What the reruns
cannot see: a chance failure (a timeout included) that hits a mutant's first run, and one that hits its rerun alone,
while the run with no mutant after passes, credits a kill; so does what an earlier rerun left in the rerun sandbox
(above), and a test that tells a mutant's id in `__STRYKER_ACTIVE_MUTANT__` from `none`, the id every run with no
mutant carries (one that reacts to the variable being there fails those runs too, so the gate has no result).
Anything else is **inconclusive**: no report, a failure (a timeout included) only in a beforeAll or afterAll hook or at
file level, an unhandled error with every test passing, or a first run that failed only on the machine's texts and was
never rerun (the gate stopped first), or a type error only of an unused `@ts-expect-error` that never met the tests
(the gate stopped first, or it is a context mutant). vitest counts a failure in a beforeEach or afterEach hook as its test's, so such a
failure counts as the test's too. A failure the mutant itself causes only at load (a module that throws while a test
file imports it), only in a beforeAll or afterAll, or only as an unhandled error repeats on every rerun, so no rerun
clears it: the test that does must fail inside its own body, where nothing stops it first. Import the module with
`import()` in a test file none of whose static imports reaches it, directly or through other files; call the hook's
code in a test of a file or describe that hook does not run for; await what rejects. A machine's failure in such a
hook (a container that would not start) is the other kind: a rerun of the gate on a sound machine can clear it.

Every run of the gate draws one fast-check seed (named on the Scope line; set SMDB_TEST_SEED to an integer to run with a
given one, anything else is refused), so a property draws the same inputs in every mutant's run as in the run with no
mutant: a property that fails in a mutant's run fails for the mutant. A pass A kill stands on one run, so a test that
can fail by chance there still credits a kill: one random in another way (its own Math.random, the clock), one that
fails for the machine in a way the list above does not hold, and one that uses a fixed port or path, since every mutant's run in pass A shares one sandbox and one temp dir: a run beside it
can hold the port or the path, and a run before it can leave the path behind. Fast tests use mkdtemp and port 0. No
`--concurrency` rules out a run beside a pass A run (pass A runs two at 1, above); only pass B, the reruns alone (a2,
b2), the runs with no mutant after them and the run of each file that killed in pass A alone run one at a time, and
so do the unchecked pass A runs at 1. That last run catches a file that fails on its own, not one that fails only now
and then; a kill from a file pass A's run with no mutant saw failing under load reruns alone in a2 instead (below,
"Which fast tests a mutant runs").

## A run with no mutant that fails beside other files

Every Stryker run starts with its run with no mutant, and when that fails Stryker stops ("There were failed tests in
the initial test run": its command runner reads only runner.mjs's exit code) and the gate ends NO RESULT. With
several gate runs on one machine, a timing test whose own wait is not scaled (helpers/time.mjs scales the
config's limits and the default bound of a wait, never a bound a test names) fails there beside other files and passes alone, a different one each time. So each tier of a run
with no mutant runs every file to its end (no `--bail`), and when it fails only in test files that ran beside other
files of that vitest run, runner.mjs reruns each of them alone, one at a time, in a vitest run of its own with no
mutant at scale 4 (runner.mjs dryTier). When every one passes alone, the tier counts as passed (runner.mjs exits 0 for
it, which is all Stryker reads) and the run goes on. At the first that fails alone, or cannot be rerun, the run fails
as before, and the gate stops NO RESULT with a line naming that file and why, beside the files the run failed in.

The files it reruns are those vitest's JSON report marks failed (a failed test, a hook, a file that failed at load; a
failed beforeAll of a nested describe marks its file failed too, seen on vitest 5.0.3) and those an unhandled error
names. That report leaves unhandled errors out, though one fails the run with every test passed, so these tiers also
load unhandled.mjs, a reporter that writes the run's unhandled errors, each with the file vitest gives it, to
`dry-<tier>.unhandled.json`. Nothing reruns, and the run fails as before, when the report or that file is missing or
cannot be read (vitest itself failed), when the run listed one file (it ran alone already: a b2 pass's run, a run
after b2 of one file), when it names no file, or when an unhandled error names no file of the report. So a run
counts as passed only when every failure vitest reported lies in a file that then passed alone, and the report names
each such file. A change that breaks a test now runs the rest of its tier before the gate stops.

The rule applies to the run with no mutant of pass A, of pass A with no checker (`a-unchecked/`), of a2 and of pass B
(the integration tier, then the child tier once the first passed), and to the runs with no mutant after the reruns
(`control-a2/`, `control-b2/`). The checks of sets (`alone-a/`, `alone-a2/`) keep their own rule: each set runs in a
vitest run of its own, its exit is recorded and the run passes whatever it does, and a set is judged whole, since the
a2 result it checks ran on the set together; rerunning its files apart would hide the failure the check looks for. A
mutant's run is never rerun by this rule: it keeps `--bail=1`, and its failure is judged as before.

The rule counts no result; it decides only whether the gate goes on. A pass A kill still needs a test to fail with the
mutant, and counts only when its file then passes alone in `alone-a/`; an a2 result counts only when its set passes in
`alone-a2/`. Those checks do not catch a file that passes alone and fails by chance under load in the mutant's own run,
and a file this rule reran is one seen failing that way, so a pass A kill from a file seen so in pass A's own run with
no mutant reruns alone in a2 instead (below, "Which fast tests a mutant runs", which also says what remains). Every
gating pass B kill reruns alone in b2 already, with the one file that failed, so pass B needs nothing more. The
report lists each such file, with its dir and log, under "Passed alone after failing in the run with no mutant beside
other files". A survivor is untouched: no test failed in its run.

A failed file's record and cost from the failed run may be cut short (a test that failed early) or stretched (one that
waited out its limit), so both come from its rerun alone, which passed. Before the rerun, runner.mjs removes that
file's record dirs from `dry-coverage/` (reach.mjs dropRecords) and the rerun records into it. A dir that cannot be
removed (a process of the failed run still holds it) stays, and the reach merges it with the rerun's, as for a file
that ran twice: the ids of both, or unsure, so a mutant's run takes the file at least as often. The file's cost in
`dry-reach.json` (pass A) and `dry-costs.json` (a2) is its cost in its rerun's own report (reach.mjs costsOf), which
holds vitest's start and end around it: more than its share of a whole run, which only makes a bound larger, and
real time, since the scale changes no test's speed. When that cost cannot be made, no costs are left.

Each rerun is bounded by its tier's limits at scale 4 (passes.mjs aloneBoundMs: 27 minutes for a fast or integration
file, as setBoundMs(1); 45 for a child file, whose test limit is fifteen steps' bounds) and by what is left of
Stryker's bound on the run with no mutant less a minute (touched.mjs gives runner.mjs that bound in
SMDB_MUTATION_DRY_MS). A rerun with no time left does not start, and the run fails, saying so. Each pass's bound holds
one rerun at its whole bound above the run itself: 87 minutes for A, A with no checker and a2 (60 and 27), and 225
for B (180 and 45); b2's stays fifteen. The reruns run inside Stryker's run with no mutant, so Stryker's time for it
and runner.mjs's `dry-ms.txt` both hold them, and the clock checks (control.mjs) still compare like with like.
Stryker builds every mutant run's budget in that pass from that time, so a pass whose run with no mutant reran a file
gives each mutant run more time: that lets a mutant that only slows its tests finish, and credits none. The checks of
a2's timeouts read the budget Stryker gave, whatever it was built from. The run after the reruns is held to that
budget by its own time, its own reruns included, which only makes that check stricter.

A rerun alone is part of its run with no mutant, which comes before every item of its Stryker run and saves none (no
line in results.jsonl or checks.jsonl), so a resume runs no item twice: a stage that runs again runs its own run with
no mutant, reruns included, in its new dir, and its mutants' reach and costs come from that dir. The gate appends the
one line of `control-a2/` or `control-b2/` only after that Stryker run returns. runner.mjs leaves `dry-again.json` in
the run's dir: per rerun its tier, its file, the name of its report and log (`dry-again-<n>.json`, `.log`,
`.include.json`), its exit, time and bound and whether the runner ended it, and whether the run with no mutant passed
(null while it runs). It writes the file aside and renames it, and a run that reran a file fails when its last write
cannot be made, leaving why in `dry-again-unwritten.txt`: the gate reads the record to send a kill of such a file to
a2 (below). When a run with no mutant fails, the gate's lines name each file the reports mark failed, each unhandled
error and its file (or "no file"), each rerun alone and how it ended, and a record that could not be written or read.
The report lists, from every stage dir the run walked (a resumed run's kept dirs included), the files that passed
alone in a run with no mutant that passed, and a record there that cannot be read.

## Which fast tests a mutant runs

Stryker's instrumented code puts each mutant behind a switch, `stryMutAct_9fa48(id) ? mutated : (stryCov_9fa48(id),
original)` (a statement or a switch case gets an `if` of the same shape), and `stryCov_9fa48` counts each id it is
given in `globalThis.__stryker__.mutantCoverage`: under `static`, or under `perTest[currentTestId]` when a test id is
set, which Stryker's command runner never does. Each instrumented file takes that object from the namespace the first
time it counts, and makes it when it is missing. With no mutant active, every place a run executes counts the ids of
its mutants. Pass A, its run with no checker and pass B each start with their run with no mutant, which names a dir
in SMDB_MUTATION_COVERAGE (`dry-coverage/` in the pass's report dir), and vitest.config.ts then loads
helpers/mutationCoverage.ts first in every test file; vitest runs each test file in a process of its own (pool
forks, isolate on), in every tier. mutationCoverage.ts loads helpers/reachRecorder.cjs, which puts a count object of its own in the
namespace before any instrumented file loads. Its `static` table and each `perTest` table is a Proxy that, the first
time an id is set in it, appends the id to the process's record with one synchronous write (a test id read for the
first time gets such a table at once, since Stryker counts into the object it assigns, not into the one stored). So an
id is on disk from the moment its place first runs, at load, in a hook, in a test or after the last hook, and stays
there when a signal ends the process: vitest ends each fork so, and tests and scenarios end their children with
SIGKILL, and no exit handler runs then. The recorder never sets the active mutant, calls no code of the tree, and
never throws into the code that counts.

The recorder makes one dir per test file process under `dry-coverage/`, named by a hash of the file's path (written
out, a sandbox's path can pass Windows' 260 characters) and the process id. Every process that reports into it
appends to a record of its own, `<pid>-<random>.jsonl`, so a process id the system reuses never appends to another
process's record. A record holds one JSON object per line: first who wrote it (the test file's own process, with the
file's path, or a child, with the token of the start that made it), whether that process had already run another
test file, and whether its recorder came late (below); then one line per id at its first count; one line per process
or worker the process starts, written before the start, with the start's token and kind; and, when a write failed, a
line saying so on the next write that works, with a `<record>.failed` file beside the record when one can be made.
A process whose record cannot be opened makes the same `.failed` file when it can, and takes SMDB_MUTATION_REACH_TOKEN
out of its own env, so a child it starts writes no record under the token of this process's start: that start then
has no record that carries its token, and the file is unsure (below) even when the `.failed` file could not be made.

The recorder hooks every way a process starts, in the test file's process and in every child that loaded it:
ChildProcess.prototype.spawn, where every async form (fork, spawn, exec, execFile, a promisified one) starts its
process with Node's own options and the env already turned into `envPairs`; spawnSync, execSync and execFileSync,
which build their env inside; and worker_threads' Worker. Each start has a kind:

- node: the program's base name is node (node.exe on Windows) or it is process.execPath; or the program is a shell
  (the platform's, as child_process starts it, or options.shell set to true) whose whole command is one simple
  command, with none of ``& | ; < > ( ) ` $ % ^`` and no line break (cmd.exe expands `%NAME%` and reads `^` as an
  escape before it parses the line), whose first word's base name is node;
- listed: the program, or the first word of such a command, is fsutil, git or sync, which run none of the tree's code
  and pass their environment on to what they start;
- worker: a worker_threads Worker;
- other: anything else, a start whose options.shell names a shell (that shell may read the command by other rules),
  and every sync call whose arguments the recorder does not read (execSync given options that are neither an object
  nor null, an execFileSync whose args are a function, a spawnSync given null options, options or an env with an
  accessor property, which may give another value on each read), which reach Node as the caller gave them, since
  Node still starts a process for some of them.

For every kind but a worker, the child's env gets three variables, in a copy (the caller's options and env stay as
they were): NODE_OPTIONS gains `--require "<the recorder's path>"` after the NODE_OPTIONS the child would have had,
SMDB_MUTATION_REACH names the test file's record dir, and SMDB_MUTATION_REACH_TOKEN names the start. Node runs
NODE_OPTIONS' preloads before the command line's, so a Node child loads the recorder before anything else and reports
into the same dir under that token, and so does a Node process that a listed program or a child starts.
runner.mjs then reads the dirs (reach.mjs readRecords) and joins them with the files vitest's report says ran, in
`dry-reach.json`. The setup file takes SMDB_MUTATION_COVERAGE out of its process's env when it loads, so a vitest that
a test starts does not take the dir as its own, and touched.mjs takes it out of its own env when it starts: runner.mjs
names the dir to the runs with no mutant of pass A, A with no checker and B (in B, to both tiers' runs) and to no
other run, whatever the shell set. No mutant run, rerun or run with no mutant that checks a pass loads the recorder.

a2 and the run with no mutant after it record no reach. a2 reruns only mutants on which some file already failed or
timed out in pass A, and a fresh run with no mutant that happened to miss the mutant would drop that file, so each a2
run takes the files its mutant's run in pass A took, which hold the one that failed: touched.mjs writes them from
`<id>-reach.json` in `a/` or `a-unchecked/` to `taken.json` in `a2/` by the mutant's key, targets.mjs writes each a2
id's key to `run-keys.json`, and runner.mjs takes every related file when a link is missing or cannot be read. a2's
own run with no mutant, and the one after the reruns, take every related file, so neither runs the smaller set an a2
run took; the gate runs those sets on their own after the reruns (below). a2's run with no mutant leaves what each
file cost there, which each rerun's budget is built from (below).

A test file's reach is the union of the ids in every record of its dir. The file is unsure, and runs for every mutant,
when:

- its dir or its own process's record is missing (the process died before it made them, or they could not be made),
  or more than one record in the dir claims to be the file's own process: nothing then says what the file reached;
- a line of a record cannot be read, or a write failed: an id may be missing;
- its process ran another test file first, whose counts are mixed with its own;
- a recorder came late: the namespace already held a count object when it started, so the counts before it are out of
  its sight (an instrumented file loaded first, as when the gate mutates the recorder itself or a file preloaded
  before it);
- it or a process under it started a worker, whose counts stay in the worker's own global;
- it or a process under it started a program of kind other, which may run the tree's code where no recorder is (a
  shell command with an operator, which may start Node under any env; a Node started under another name; a sync start
  whose arguments the recorder cannot reproduce exactly);
- a start of kind node has no record in the dir that carries its token: that child may have run the tree's code
  without the recorder (a Node that never read NODE_OPTIONS, a program named node that is not Node, a start that
  failed, a child ended before its recorder wrote, a child whose record could not be opened);
- a process under it is also a test file's own process (a test that runs vitest with this setup file) and starts a
  process: the child's env names only the newer dir, so the older one cannot follow it.

When one file ran twice, it is sure only when both dirs are. A file whose every test is skipped runs no hook, but its
record is on disk from its load on, so it is sure, with the ids its import counted. A test that mocks child_process
starts nothing through the mock. What the records do not see: a process started by other means than child_process or
worker_threads (a native addon, Node's internal bindings); code a listed program runs by itself; and counts made after
a test replaces `globalThis.__stryker__` or its count object (no test of the suite touches them). Each mutant's run
then takes:

- every related file, as `vitest related` as the run with no mutant did, when there is no reach (that run left no
  report, or a reach that cannot be read) or when every file reached the mutant or is unsure;
- otherwise the files that reached the mutant and the unsure ones, by name (above, through
  SMDB_MUTATION_INCLUDE);
- no file when none of them reached it and none is unsure. Stryker then counts the mutant as a survivor, the report
  says "no fast test reached it" beside it and counts such survivors, and it goes on to pass B like any other.

A dropped file cannot kill the mutant: a mutant's run is the run with no mutant until the mutant's place first runs,
so a file that never ran that place with no mutant never runs it with the mutant either. That holds for a test that
does the same on every run. One whose path turns on timing (a race, a retry on a timer), randomness (Math.random, the
clock) or the machine can reach a place in a mutant's run that it missed in the run with no mutant; such a mutant then
shows as a survivor. Code after the file's hooks (the part after the suite of an aroundAll at the top of the file, the
teardown of a file-scoped fixture) is counted when it runs before vitest ends the fork. Async work started earlier and
not awaited (a timer, or a write queue's flush) is timing too: when the run with no mutant ended before it ran, the
file is dropped for a mutant only that work reaches, which then shows as a survivor "no fast test reached it", though
in a run where the work did run the mutant could have made it throw (vitest reports an unhandled error and exits 1,
Stryker counts a kill and the gate reports it inconclusive). A writer who sees that label should look for async work
that outlives the file's tests. `<id>-reach.json` in the pass's dir names the files a mutant's run took
(`"related"` for every related file).

No run with no mutant of pass A runs the smaller set a mutant's run takes, so a file can fail there for reasons of
its own: it needs state a dropped file leaves behind (a path outside its DATA_DIR, a process that outlives that
file), or it fails on its own. Stryker would count that failure as a kill. So after pass A and its run with no
checker, the gate runs each test file that killed a mutant there alone, once, with no mutant (`alone-a/`): a Stryker
run of its own over the killed mutants' spans (a fresh sandbox, the same code made and none of it active, at four
times the config's time limits, as every run with no mutant), whose run with no mutant runs each such file in a vitest run of its own, as a mutant's run takes files.
Each such vitest run has its own bound: per file, the config's hook limit twice (a beforeAll and an afterAll) and its
test limit, at scale 4, plus a minute to start (passes.mjs setBoundMs; 27 minutes for one file). runner.mjs ends a run past it, with every process it started (helpers/endTree.mjs), and counts it as
failed. Stryker's bound on the whole run with no mutant is the sum of those bounds plus five minutes (passes.mjs
setsBoundMinutes), so a file that hangs is ended by its own bound and only takes its kill back. runner.mjs leaves
the files, exit and time of each run in `dry-alone.json` (logs `dry-alone-<n>.log`). A kill whose file failed there,
ran past its bound, or left no exit, does not count: the mutant goes on as a run that failed only on the machine's
texts, so a gating one reruns alone in a2 and a context one is inconclusive, and the report lists each such file and
why under the runs with no mutant. When that Stryker run cannot run at all (past its own bound included), the gate
stops NO RESULT.

This check runs each file alone, not the set the mutant's run took. It does not catch a file that passes alone and
fails with no mutant only beside the other files of that set (state a kept file before it leaves, which a dropped
file between them resets in the full run, or another order of the files); fast tests use mkdtemp and port 0, which
rule out most such state. Nor does it catch a file that passes alone and fails by chance in the mutant's run (a
timing test under load, for one). For a file seen failing that way, the gap is narrowed: when a run with no mutant of
pass A or of its run with no checker failed in the file beside other files and the file then passed alone (above, "A
run with no mutant that fails beside other files"), each pass A kill it made is taken back before `alone-a/` runs
(touched.mjs flakyCheck, verdict.mjs uncreditFlaky), so a gating one reruns alone in a2 and counts only if it repeats
there, one at a time at scale 4, and a context one is inconclusive; the report lists each such file and its kills
under the runs with no mutant. Such a file can still fail by chance twice, in the mutant's run and in its a2 rerun,
and then credits the kill. The files are every rerun that passed in the `dry-again.json` of each dir pass A's results
came from, whatever that record says of its run (reach.mjs flakyFiles). Each of those dirs ran its mutants only after
its run with no mutant had passed, and such a run passes only once runner.mjs has written that file whole (aside, then
renamed); one that cannot write it fails, naming why in `dry-again-unwritten.txt`. So a resume reads the same files
and sends the same mutants to a2. A `dry-again.json` there that cannot be read stops the gate NO RESULT, naming it,
since which kills stand on one run would not be known. What remains beyond that: a file that never failed in pass A's
run with no mutant and fails by chance in one mutant's run still credits that kill, as any pass A failure that stands
on one run does (above, the end of "The passes"); so does a file seen failing under load only in a later run with no
mutant (a2's, the runs after the reruns), which comes after pass A's kills were sent on.

a2 reruns a mutant on the set its run in pass A took (above), a mutant whose kill `alone-a/` took back included, and
the run after the reruns takes every related file, so it never runs that set without the dropped files. After that
run, the gate runs each distinct set an a2 kill or timeout ran on, when that set was smaller than every related file,
once with no mutant (`alone-a2/`), each in a vitest run of its own with a2's time limits, in the same kind of Stryker
run and with the same bounds at scale 4 (verdict.mjs bySet). An a2 kill or timeout is voided when its set failed
there, ran past its bound or left no result, or when the set cannot be read from its `<id>-reach.json`. An a2 timeout
is also voided when its set took longer there than the budget that rerun had: for one the runner ended, the set's own
budget (four times what its files cost in a2's run with no mutant, plus a minute; a budget that cannot be made voids
it), and for one Stryker ended, the budget Stryker gave each a2 run (verdict.mjs voidFailedSets). A set that takes as
long with no mutant as its rerun was allowed shows a slow machine, not a slow mutant. The mutant is then
inconclusive, and the report lists each such set and why under the runs with no mutant. When that Stryker run cannot
run at all, the gate stops NO RESULT.

Stryker builds each mutant run's budget from the pass's run with no mutant, which ran every related file and loaded
the setup file in each: in pass A twice that run plus ten seconds, in a2 four times it plus a minute, however few
files a mutant's run takes. A run of a few files fits in it with room to spare: a run with no mutant of some 660
files can take half an hour, so a mutant that blocks the event loop (which vitest's own limits cannot end) in a run
of two dozen files that takes a minute would hold its slot for an hour, and a mutant that only slows those files
would finish inside that budget and survive. So a run of named files is judged against the time its own files take
with no mutant, which is the owner's ruling of 2026-11-11 (above, "The passes"):

- a mutant's run in pass A, or in pass A with no checker, is ended past three times what its files cost in that
  pass's run with no mutant, plus two minutes for vitest to start and end (passes.mjs RUN_BOUND). Pass A runs
  several mutants side by side on a machine that may be busy, and three times leaves room for that. A run past it is
  a timeout, never a kill: a gating one reruns alone in a2, exactly as one Stryker timed out does, and a context one is
  listed as a timeout.
- an a2 rerun is ended past four times what its files cost in a2's own run with no mutant, plus a minute: the formula
  Stryker uses for the whole pass, on the rerun's own files (passes.mjs A2_BOUND). a2's run with no mutant takes every
  related file, one at a time and at a2's time scale, as each rerun runs, so its costs are what the files take under
  the same conditions; it leaves them in `dry-costs.json` in `a2/` (reach.mjs writeCosts). A rerun the runner ended
  is a timeout of a2, and counts as a confirmed timeout, as a rerun past Stryker's budget does.

Each run with no mutant is on one worker, so its files run one after another, and a file's cost is its own span and
the gaps on both sides of it: from the end of the file before it (for the first, from the report's start) to the
start of the file after it (for the last, to the time runner.mjs makes the costs, after vitest exited), as vitest's
report of that run gives the times (reach.mjs costsOf). vitest gives a file's start and end as those of its tests, so
the fork, the imports, collection and a beforeAll fall in the gap before it, and an afterAll in the gap after it. A
gap holds the end of one file and the start of the next, and the report cannot split it, so each of the two is given
the whole gap; the costs add up to more than the run took, which only makes a bound larger. A file none of whose tests
ran (each skipped, or none collected) has no times of its own; it ran inside one of the gaps, so it costs the widest of
them. runner.mjs leaves pass A's costs in `dry-reach.json` beside the reach. It leaves none when the report has no
start, times that cannot be read, times that overlap, or no file whose tests ran, or when its last file ends after the
costs are made.

The report's times come from the wall clock, which a clock step moves. runner.mjs also times the run by the monotonic
clock from before vitest starts (as it times `dry-ms.txt`), and leaves no costs when the wall-clock time from the
report's start to the end is longer than that time plus a second and a hundredth of it: the wall clock stepped forward
during the run. The margin holds the wall clock's coarse ticks (about 16 ms on Windows) and NTP's slewing of it (at
most 500 ppm) with room to spare, and a step within it only raises a cost, by at most twice the margin. A step back
shrinks a cost by at most the span or gap it falls in; a longer one makes the times overlap, which leaves no costs.

A run is not bounded this way, and Stryker's limit alone applies, when it takes every related file (no reach or no link
to pass A's files, or a take that holds every file of the run with no mutant), no file, or a file with no cost, when
there are no costs, and when the bound would pass Node's limit on a timer (2^31-1 ms, about 24.8 days), past which a
timer fires at once. Stryker's limit stays on a bounded run too, and ends it first in the rare case it is the smaller.

runner.mjs ends a run past its bound with every process it started (helpers/endTree.mjs), leaves `<id>-bound.json`
in the pass's dir (the bound in ms and the number of files the run took) and exits 1. Stryker counts that exit as a
kill; the gate reads the mark beside a result of pass A, pass A with no checker or a2 (`a/`, `a-unchecked/` and `a2/`
only) and records a Killed result with the mark as a timeout, as it records one Stryker reports as Timeout
(verdict.mjs endedByBound). The report gives a pass A one as ended by the gate's bound, with its seconds, and an a2 one
as a run past its own budget alone, with that budget's seconds. An a2 timeout the runner called takes every check an
a2 timeout takes: its set runs with no mutant and must fit that set's own budget (above), and the run with no mutant
after the reruns must pass and fit Stryker's budget ("The passes", item 4). A mark beside any other result (Survived,
for one) changes nothing. A vitest that has exited on its own by the time the bound fires keeps its own exit and
leaves no mark. One that exits in the instant between the runner's check that it still runs and the kill keeps its
own exit when that exit is 0, and on POSIX when it is not 0 as well, since the runner tells its own exit from the kill
by the signal; on Windows, where an ended process shows only an exit code, a non-zero exit in that instant is marked,
and the run counts as a timeout. The runs with no mutant are bounded only as above (a set's own bound). Pass B and b2
keep Stryker's budget. Pass B's run with no mutant records no cost per file, so there is nothing to build a bound from,
and a timeout in pass B is never counted as a kill: a hang there costs time and cannot cost a wrong kill. A b2 rerun
takes the one file that failed in pass B, which is all its own run with no mutant takes, so Stryker's budget there is
already built from the run's own file.

## Which tests a pass B mutant runs

Pass B's run with no mutant records reach as pass A's does, in both of its tiers: runner.mjs names `dry-coverage/` in
`b/` to its integration run and to its child run, and builds `dry-reach.json` there from both tiers' reports (the
integration files first, then the child ones, each tier in the order its report lists them) and the records, by the
rules above. A child test file runs each scenario step through helpers/child.ts as a Node child of the test file's
process, so the recorder gives the step its preload through NODE_OPTIONS, and the step and every Node process under it
(the bot a BotManager forks, a lock holder) report into the test file's dir under the token of the start that made
them. The file's reach is the union of what its own process and those processes recorded, and a start of kind node
that left no record makes the file unsure, as above. A step prints the modules it loaded, and child.ts takes this
root's recorder among them as it takes the fork guard (below, "Child scenarios"). An integration test's processes
report by the same rules; a container is started through Docker's API, not as a process, and runs only the files a
test copies into it, which the records do not see (no test copies a file of src into one today: the oracle's
container gets test/oracle/oracle.mjs, nb5Tls's its certificates).

The reach is built only when both tiers' runs passed (a file rerun alone after failing beside others included, with
its rerun's records, above) and each left a report with its list of files: a tier that
left none, or a failed run (which ends the pass anyway), leaves no reach. An integration tier no file is related to
lists none, and then the child files are the whole reach. Each survivor's run in pass B then takes:

- every related integration file and then the whole child tier, as the run with no mutant did, when there is no
  reach, when it cannot be read or names a file of the fast tier, or when every file reached the mutant or is unsure;
- otherwise, of each tier, the files that reached the mutant and the unsure ones, by name (SMDB_MUTATION_INCLUDE):
  the integration ones in a vitest run of their own, then the child ones in another, a tier with none of them
  taking no run, and the run ends at the first that fails, as a whole pass B run does;
- no file when none reached it and none is unsure. The run then exits 0, Stryker counts the mutant as a survivor, and
  the report says "no test of pass B reached it" beside it and counts such survivors.

Each run leaves `<id>-reach.json` in `b/`, naming the files it took (`"related"` for every related integration file
and the whole child tier). A dropped file cannot kill the mutant for the reason given above: a mutant's run is the run
with no mutant until the mutant's place first runs, and a file whose processes never ran that place with no mutant
never run it with the mutant either. What that does not cover is what it does not cover in pass A: a place a file
reaches only on some runs (a race, a retry on a timer, randomness, the machine), and a process that outlives its test
file. Such a process, one a step leaves running, keeps writing into the dir, but what it reaches after runner.mjs
read the records is not in the reach. Either way the file is dropped and the mutant shows as a survivor, never as a
kill. A kill counts as it did with every file: b2 reruns the mutant alone with the one file that failed, so a file
that failed in the smaller set for state a dropped file would have left or cleared has to fail again alone, and the
run with no mutant after b2 takes every file that failed in pass B, together, one vitest run per tier. b2 and the run
with no mutant after it name their files and record nothing, and no other run of pass B gets a coverage dir.

Pass B's run with no mutant runs every related integration file and the whole child tier on one worker, which for a
change to widely imported files takes more than an hour; Stryker's bound on it is 225 minutes (passes.mjs
dryRunTimeoutMinutes), since a run past it ends the gate NO RESULT before any survivor runs: 180 with room for a child
test and its hooks to hang at four times their limits so that vitest names the file first, and 45 for one child file
rerun alone at its whole bound (above, "A run with no mutant that fails beside other files"). b2's bound stays fifteen
minutes, since each b2 pass's run with no mutant takes one file, and the bound on the run with no mutant after b2,
built from it, stays 120 minutes per file plus five.

## Stopping and resuming

A gate run over a large change takes days, and Stryker holds every result in memory until a pass ends, so a run that
stops (a crash, a reboot, a kill) would keep nothing. The gate saves as it goes instead, and `--resume <report dir>`
continues the run there. Stryker's own incremental mode stays off (`incremental: false`): with the command runner it
reuses every status with no regard to the tests, its key holds no pass, and it writes its file only on a signal it
can catch.

A resume continues each stage where it stopped and never runs an item twice, so a stopped run cannot give a mutant
more chances to be killed than a whole run. A check that ran again in full would give each flaky test or flaky
machine a second roll: a kill an earlier attempt of the check had already taken back could stand on a fresh one that
passes by chance.

The stages, in the order a run makes them: pass A (`a`), pass A with no checker (`a-unchecked`), each killing file
alone (`alone-a`), a2, the run with no mutant after it (`control-a2`), the sets an a2 result ran on (`alone-a2`),
pass B (`b`), each b2 group (`b2-1`, `b2-2`, ...) and the run with no mutant after b2 (`control-b2`). A stage that
has nothing to run (no unused `@ts-expect-error`, no pass A kill) makes no dir.

What is saved, and when:

- `run.json` in the report dir, once, before pass A starts: the tree's print as the gate took it at its start (every
  file git lists: size, time and content), the print of the package locks, the scope (the merge-base commit of
  `--base`, or the `--mutate` patterns), the targets planned from it, the fast-check seed, and what runs the tests
  (`setup`: the Node binary's path and version, and a test's stand-in for vitest, `''` for none).
- `lock.json` in the report dir, made with the exclusive flag before anything else is written there, holding the
  process id and start time of the gate run or resume using the dir, and removed when it exits.
- In each dir of a Stryker stage (pass A, a-unchecked, a2, pass B, each b2 group): `targets.json` (the keys of the
  mutants it runs for; pass A on every mutant has none) before Stryker starts; `plan.json` when Stryker's plan is
  ready and before any check or run: every planned mutant's id and key (keys.mjs, places from 1), file, place, mutator
  and replacement; and `results.jsonl`, one line per result of a mutant the stage runs for, as Stryker reports it
  (key, id, status, statusReason), CompileError and Ignored included. Stryker does not await a reporter, so each line
  is one synchronous append, on disk before Stryker goes on. Every stage reads its results from these lines, in a new
  run as in a resume, so a resume reads a stage back exactly as the run made it.
- In each dir of a check with no mutant (alone-a, alone-a2, control-a2, control-b2): `checks.json` (the items it runs
  for: each set of test files, or the one run) before it starts, and `checks.jsonl`, one line per finished item:
  runner.mjs appends a set's files, exit and time as soon as that set ends, and the gate appends the outcome of the
  run with no mutant after the reruns (why it failed, or `''`). A set the runner left no line for in a run that ended
  gets a line with no exit, so it counts as having left no result, as in a whole run.
- `done.json` in a stage's dir, as its last act, once every item it is for has its result saved and before the gate
  acts on its outcome: written aside and renamed, so it is whole or not there.

A resume first takes lock.json: one whose process still runs refuses the resume (another run may be using the dir;
if that process is no gate run, remove the file), one that cannot be read refuses it too, and one whose process no
longer runs (a gate that was killed) is taken over, which the report says. It then takes the tree's print and the
package locks' print as a run does, and compares them with run.json's (tree.mjs treeChanges). Any difference ends it
NO RESULT, exit 2, naming the first ten files that differ and their count, with no pass run: results made on another
tree say nothing of this one. The print holds file times on purpose: the stopped run never reached its own
end-of-run check, so an edit made and undone while it ran shows only by its time. A run.json that is missing or cannot
be read ends it the same way, since the tree, scope and seed the results belong to are not known; so does a Node
binary (path or version) or a stand-in for vitest other than the saved one, since every test command runs on that
Node (runner.mjs) and a kill made under another one, or under a stand-in, says nothing of a run under this one; and so
does a plan made now from the saved scope that differs from the saved targets. It then runs with the saved seed,
whatever SMDB_TEST_SEED says, so a property draws the inputs it drew for the saved results.

A resume then walks the stages in the same order (resume.mjs stageOf). A stage's dirs are its own name and the
`-r<n>` forms earlier resumes made of it, in that order, and what the stage holds is every saved result in them:

- A stage with `done.json` is not run again. Its saved results are its output, and the gate handles them with the
  same code a new run uses on the results it has just saved, so what later stages read (the kills taken back, the
  voided reruns, the mutants sent on) is what the stopped run had.
- The first stage without `done.json` runs only the items that have no saved result, in `<stage>-r<n>`, and the saved
  ones count as its results. For pass A these are the mutants of the plan its first dir saved (a run that stopped
  before Stryker made that plan runs pass A whole); they run as a pass on a subset runs: their spans as the patterns,
  their keys as the targets, the type checker on. A mutant the dir's plan does not hold is settled there as made at
  no place, and runs nowhere again. Stryker makes a fresh run with no mutant before the remaining items in every
  stage it runs (its budgets come from it), so their reach, costs and budgets come from that run in their own dir,
  and each result is read against the dir it ran in.
- Every later stage runs as in a new run.

Nothing a resume reads is guessed at. Each of these ends it NO RESULT, exit 2 ("the run in <dir> cannot be resumed:
<why>; no pass ran"), before any stage runs: a saved file that is there but cannot be read (a whole line of a
`.jsonl` that does not read, among them a status Stryker never reports for a tested mutant, which the verdict would
count as no failure); a result line for an item its dir did not run for; an item with two results, in one dir or in
two; a result whose id is not the one its dir's plan gives its key; results with no `plan.json`; a dir that ran for
other items than the stage is for now or had left; a dir after the one that holds `done.json`; `done.json` in a dir
whose stage has items with no result; and a dir of a stage the walk does not reach (one after the first stage that
did not finish, or one this run makes no use of). Only the last piece of a `.jsonl`, after its last line break, is
dropped: that is the line the stop cut short.

Stryker can make one mutant twice at a place, under two ids: its Regex mutator does so for a pattern with two like
alternatives, such as `(?:^|^)`. The gate keeps the key's first mutant: plan.json names it once, a pass on some of
the mutants lists only its id, and the result of the later one is dropped, so the key is judged once and counts once
(in a pass on every mutant Stryker still runs the later one's tests, and only its results.jsonl line is dropped). A saved plan.json that holds a key
twice reads the same way: its first entry stands, and a saved result under the later entry's id is dropped.

A runner.mjs that runs sets writes `runner-<pid>.json` (its process id and start time) in its dir before its first
set and removes it when it exits. It watches the gate that started it (SMDB_MUTATION_GATE_PID): once that process is
gone, it ends the set in flight with every process it started, adds no line for it, and exits. A resume, after it
takes lock.json, waits up to ten seconds while a `runner-<pid>.json` in a stage's dir names a process that still runs,
and then refuses ("names process <pid> ... which still runs and could still add a result there"); one that cannot be
read refuses it too. So a set a killed gate left in flight runs again only once that run is gone and has left no line.
This covers the runners of set checks only: the runner.mjs of a mutant run writes no such file, and when the gate's
process alone is killed (not its tree) those runs and their vitest keep going until they end on their own, so stop
the whole tree before a resume. A runner.mjs ended by a hard kill leaves its
file naming a process that no longer runs, which a resume passes over.

Resume `n` is one more than every `-r<n>` the report dir's names hold, and writes `resume-r<n>.json` when it starts.
No dir of an earlier run is written again and nothing of it is deleted. A summary.txt or mutants.json already there
is moved to `summary-before-r<n>.txt` or `mutants-before-r<n>.json` before the resume writes its own. A resumed run's
end-of-run tree check is a new run's.

## The report

`test/mutation/reports/<time>-<process id>/` (ignored by git; delete it whenever you like):

- `summary.txt` is the L5 report for the review packet: the scope, what was not mutated and why, patterns or lines no
  mutant touched, the changed lines that can move others, the places code was taken out, the gating mutants by
  outcome, every survivor, silenced and inconclusive mutant with its place and replacement (with why a kill or timeout
  did not count, "no fast test reached it" for a survivor whose pass A run took no test file, and "no test of pass B
  reached it" for one whose pass B run took none), the confirmed
  timeouts, the context mutants, the runs with no mutant that checked a pass (each file whose pass A kills were sent
  to a2 because pass A's run with no mutant saw it failing under load, each file that killed in pass A run
  alone, naming each that failed there and why, the runs after the reruns, and each set an a2 result ran on, naming
  each whose results were voided and why), each test file a run with no mutant failed in beside other files and that
  then passed alone (with its dir and log), why the gate
  stopped or which files changed during the run, and the verdict. A resumed run's report says so under the scope:
  each stage it read back whole, the stage it went on with (how many results it kept, from which dirs, and how many
  items ran now and where), and a lock.json it took over.
- `mutants.json` has the run's fast-check seed and every mutant: its place, original text and replacement, whether it
  gates, and per pass its status, the report dir its id is in (Stryker numbers each run's mutants anew), the test
  that killed it (for a mutant pass A met again with no checker, its pass A is that run, in `a-unchecked/`) and, as
  `unreached`, whether its run in that pass (A, A with no checker, or B) took no test file because none reached it. A
  resumed run's also has `resume`, its number, and `resumed`, the lines of its report on what it read back and kept;
  a saved result's dir is the one it ran in.
- `run.json` holds what a resume reads first (above, "Stopping and resuming": the prints, the scope, the targets, the
  seed and what ran the tests), `lock.json` is there while a run uses the dir, and each resume leaves
  `resume-r<n>.json` (when it started, its concurrency and `--keep`).
- `a/`, `a-unchecked/` (pass A again with no checker), `a2/`, `b/` and `b2-1/`, `b2-2/` (one per test file that failed in pass B: a kill, or a failure only on the machine's texts) hold, for each mutant run, one vitest
  JSON report and log per tier it ran (`<id>-<tier>.json` and `.log`; a run in `b/` can reach both integration and
  child; a nested mutant a pass is not for runs nothing; `dry-*` is the run with no mutant, `dry-ms.txt` its monotonic time and `dry-timing.json` Stryker's;
  `dry-<tier>.unhandled.json` its unhandled errors, and `dry-again.json` and `dry-again-<n>.*` the reruns alone of the
  files it failed in beside other files, which `control-a2/` and `control-b2/` can hold too).
  `a/`, `a-unchecked/` and `b/` also hold `dry-coverage/` (one dir of records per test file process: fast in `a/`
  and `a-unchecked/`, integration and child in `b/`) and `dry-reach.json`, the reach built from them; each mutant
  run there and in `a2/` leaves `<id>-reach.json`, the files it took. `a2/` also holds `taken.json`, the files each
  target's run in pass A took, by its key, and `dry-costs.json`, what each file cost in a2's run with no mutant; each
  dir with run-ids.json holds `run-keys.json`, each of those ids' key. A run the runner ended at its bound in `a/`,
  `a-unchecked/` or `a2/` leaves `<id>-bound.json`.
  `a-unchecked/`, `a2/`, `b/` and `b2-*/` also hold targets.json and run-ids.json, the mutants the pass is for. A run
  of named test files leaves the list it gave vitest in `<id>-<tier>.include.json` beside its report. `alone-a/`
  holds each file that killed in pass A run alone with no mutant, and `alone-a2/` each set an a2 kill or timeout ran
  on, run with no mutant (`dry-alone-<n>.json`, `.log` and `.include.json`, and `dry-alone.json`, the files, exit and
  time in ms of each run). `control-a2/` and `control-b2/` hold the runs with no mutant after the reruns. Each stage's
  dir also holds what a resume reads ("Stopping and resuming": `results.jsonl`, or `checks.json` and `checks.jsonl`,
  and `done.json` once it finished). A resume adds `<stage>-r<n>/` for the first stage that had not finished, which
  holds what the stage's own dir holds, for the items it ran there.

The verdict is FAIL when a gating mutant ends Survived, NoCoverage, inconclusive (a pass that made no mutant at its place included), RuntimeError, or Ignored (a
`// Stryker disable` comment needs the same justification in the notes as a survivor). A confirmed timeout counts as
killed and is listed: a rerun alone in which a test or its beforeEach or afterEach hook ran past its scaled limit, or
the whole run past its budget, which is built from what its own files take with no mutant whenever those costs are
known, so a mutant that only slows its own tests that much counts as killed (the owner's ruling of 2026-11-11, above). CompileError counts as killed by the type checker, unless its only error is an unused
`@ts-expect-error` (a gating one then meets pass A's tests with no checker, above). The verdict is NO RESULT when no src file
changed, when no gating mutant was made, when every gating mutant was a type error (no test ran against the change),
when the type checker would judge a file outside the tree, when what it reads is not what the root lockfile ships
(test/'s TypeScript, or npm's record of the root install) or that lockfile names no TypeScript or cannot be read,
when a pass could not run (its run with no mutant past Stryker's bound on it included: 87 minutes for A, A with no
checker and a2, where that run takes every related fast file and can take half an hour on a busy machine, 225 for
B, which runs every related integration file and the whole child tier, each with room for one file rerun alone, and
fifteen for b2, which runs one file, each on one vitest worker (passes.mjs dryRunTimeoutMinutes); Stryker's log above
the report then says the initial test run timed out; and a run with no mutant that failed in a file that failed alone
too, or in a way no file accounts for, above), when a run of pass B or b2 timed out while the clock
of Stryker's process stepped during that pass's run with no mutant (or its times could not be read), when Stryker
mutated a file no target names, when the run of each file that killed in pass A alone, or of each set an a2 result
ran on, could not run (past Stryker's bound on it included: the sum of its vitest runs' bounds plus five minutes,
passes.mjs setsBoundMinutes; a single vitest run past its own bound only takes back what it checks), when
the run with no mutant after the reruns failed (or ran past the reruns' budget, or its times could not be read),
when the tree changed during the run, or when a test's stand-in replaced vitest (SMDB_MUTATION_VITEST, for the
gate's own tests only); the report then says why, with the passes that did finish.

## Survivors before a pass ends

Until pass A ends, only Stryker's memory ties a mutant id in `a/` to its file, place, mutator and replacement, so a
run that is still going, or one that died, names no survivor. survivors.mjs makes that list again and reads each id's
files in `a/`:

    node test/mutation/survivors.mjs --report <run>/a --sandbox <checkout>/.stryker-tmp/sandbox-XXXX [--sandbox-name sandbox-XXXX] --out <dir> [--tree <checkout>] [--base REF] [--mutate PATTERN]...

- The sandbox must be the one the run in `--report` made. Each vitest report names it in its test files' paths
  (`.stryker-tmp/sandbox-XXXX/test/...`), and the tool refuses (exit 2, nothing written) when the run with no mutant
  or any report it reads names another one, or when it lists ids and no report names one: another run's sandbox of
  the same tree can prove every file while its ids sit off the report dir's, which would give each mutant its
  neighbour's state. The name expected is the last part of `--sandbox`; for a copy under another name,
  `--sandbox-name` gives the original one.

- The plan is the gate's own: `--mutate` patterns as given, or else planFromGit from the merge-base of `--base`
  (default HEAD) and HEAD in `--tree` (default this checkout), then only the files a target can gate in, as touched.mjs
  makes it. The tree's files must be the ones the run mutated. The only git commands it runs are the planner's reads, each with
  GIT_OPTIONAL_LOCKS=0 beside the process's env, so a read never refreshes the index or takes `.git/index.lock` in a
  tree where a gate run or the owner is working.
- Stryker 10.0.0 instruments all the files in one call, and its ids run on from file to file, so an id depends on the
  files before it. The tool instruments each file alone with Stryker's own instrumenter and default mutator options,
  passes it through disableTypeChecks as Stryker does before writing it into the sandbox, and shifts its ids by the
  difference between the first id each text names. A file is proven only when that text equals the sandbox's copy
  exactly; otherwise it is unproven, named with the reason, and none of its mutants is listed, since an id the text
  does not prove may belong to another mutant.
- An id's state: passed when its `<id>-reach.json` names no file ("no fast test reached it") and the run left no
  `<id>-fast.json` (a report beside such a reach is a test run the reach did not foresee, so the id is unknown), or when
  `<id>-fast.json` is a finished vitest report in which every test passed (success true, no failed test or suite,
  every file entry passed, every test passed, was skipped or is a todo and at least one passed, and exactly the files its reach names, or for
  `"related"` those of the run with no mutant: the files in `dry-reach.json`, or else those `dry-fast.json` ran); failed when a report holds a failure; unknown for any other file it
  left (a run in flight, timed out or killed, half written, or a worker that died while a test was still running,
  which vitest writes as success true with that test pending); no run when it left no file (the type checker ended
  it, or the pass has not reached it).
- `--out` gets survivors.json (the gating survivors' keys, keys.mjs, as `b/targets.json` holds them),
  survivors-context.json (the context ones), mutants.json (each key once, at its first id, with its place, mutator,
  replacement, original text, gating, state and `unreached`; a later id Stryker made with the same key counts as
  mapped, not as a stray) and summary.txt, which it also prints. It refuses an `--out` inside
  the tree, inside its own checkout, or inside the sandbox or the report dir or their checkouts, and writes nowhere
  else: a new file in a tree ends a gate run there NO RESULT. Exit 0 when every mutated file was proven and every id
  in the report dir matched a mapped mutant; 1 when a file was not proven, or when some id matched none, since then
  the plan left out a file the run mutated and survivors may be missing (the results found are still written); 2 for a usage error or when nothing could be read.
- What the files cannot show: Stryker judges a run by vitest's exit code, not its report. vitest 5.0.3 exits 1 on an
  unhandled error or rejection while its JSON report reads success true with every test passed, and with only the
  JSON reporter it prints nothing of the error to the log, so such a run is listed passed while the gate counts it
  inconclusive. A timeout Stryker called after the report was complete cannot be seen either: it is listed passed
  while the gate counts a timeout. Both errors list as a survivor a mutant the gate will not count as one; the
  unknown ones are in mutants.json, to look at once the pass ends.

## Child scenarios

test/child/*.test.ts run scripts from test/child/scenarios/ through helpers/child.ts, one step per process, so module
state starts clean the way it does after a real restart. The rules, which make a mutant visible in a child and keep a
child away from anything real:

- the bot root comes from the file's own place (never a fixed path), so a sandbox runs its own dist;
- the child's cwd is its own data dir (the bot's `dotenv/config` imports read `.env` from the cwd, and the root `.env`
  of a main checkout holds the real token);
- its env, like each test's own (helpers/setup.ts), keeps only the platform's variables, the test tools' (vitest,
  Docker, testcontainers, the active mutant) and the suite's own SMDB_ ones (helpers/env.ts): every other variable is
  taken out, whoever would read it (src by name or through configManager, pg, dotenv, discord.js, git), and
  unit/envScrub.test.ts holds the list against what src reads. pg is pointed at no server (PGHOST, PGPASSFILE) and git
  at no repository above the bot root or the temp dir (GIT_CEILING_DIRECTORIES: a sandbox sits inside the checkout and
  holds no .git, and test data dirs and child cwds sit under the temp dir), with NODE_ENV `test` and its own DATA_DIR;
  the code that reads DATA_DIR or holds a fixed root (`/data`, `/app`) is never mutated (What it mutates), and a process started
  with an env of its own that lacks DATA_DIR throws, in a test and in every child step: fork, spawn, exec, execFile,
  their sync forms, a promisified exec or execFile, and a worker_threads Worker (helpers/forkGuard.cjs, which setup.ts
  loads and child.ts preloads; src/webui/botManager.ts forks the bot so, and a mutant that empties that env must fail,
  not reach `/data`);
- every wait is bounded, and a step past its bound is ended with every process it started that still descends from it
  (helpers/endTree.mjs, by parent links: one whose parent already exited is not found, and none is where ps is
  missing, so a scenario that starts processes keeps each one's parent alive; a step that already exited is not
  walked, since its pid can be another process's by then, so what it started and left holding its output is not
  ended either); a step prints one `RESULT`
  line with its result and the modules it loaded; the helper fails unless the fork guard is among them and every other
  one sits under this root's dist, but for this root's reach recorder, which a step of pass B's run with no mutant
  preloads through NODE_OPTIONS (above, "Which tests a pass B mutant runs") and which calls no code of the tree. Any
  other test helper, and any module of another checkout, still fails the step.

The child tier's globalSetup runs build.cjs `--if-stale`: it rebuilds dist unless the stamp matches both what dist was
built from (every file under src, links followed, but none under an entry named .git or node_modules, a dir it
cannot list stopping the build; tsconfig.json, build.cjs, the typescript version) and what dist holds now, so a dist
that another build, a branch switch or a hand edit changed is rebuilt. A package installed under src is held, like
the root's install, only through the typescript version, though tsc can carry from it into dist (a const enum's
value, a file a reference path reaches); none is installed there today. The source is hashed before the build, and
its files' sizes
and write times are checked after it, so an edit saved meanwhile, even one undone again (a stash, then a pop), fails the
build unstamped. A fresh dist is seen without taking the lock. The lock, `dist/.build-lock`, is a file that holds its
owner's process id, taken only to build, and keeps two runs in one checkout from building over each other: a live owner
is waited for up to ten minutes. A lock is never taken from another process, so one left by a build that died (killed
mid-build) stops the next run, which names the file to remove. Like `npm run build`, it never deletes the output of a
removed source file.

## Proven locally

The two files below that run the gate itself are vitest's project `gate` (test/vitest.config.ts), with one worker, as
each changes the tree and the package locks that every gate run of the other prints and compares: `node test/run.cjs
--project gate` from the bot root runs them, one after the other; `npm test` runs them after the integration project
and before the child one. Both refuse in a worktree, whose test/node_modules is a link.

- The bite, integration/mutationBite.test.ts: one gate run on one line of each of two files whose related tests are
  few. Every mutant of PayPal's environment line in src/bot/internalSetup/utils/payment/paypalProvider.ts, which only
  a few unit tests import (the payment registry loads it by a lazy require), dies in pass A to those tests except one:
  `''` in place of the default `'sandbox'` leaves the sandbox URL, since only `'live'` picks another, so no test can
  kill it and the run also shows the FAIL verdict and how a survivor is listed. In src/bot/index.ts, the bot process's entry,
  which no src file imports, the base the entry registers the path aliases on (`'..'` made `''`), which every
  in-process test mocks away and only a real process that loads an aliased import uses, survives pass A and dies in
  pass B to child/nb10Scenarios.test.ts: the NB10 bot process (scenarios/nb10Child.cjs) loads the writer lock through
  the `@internal/` alias, as an installed module imports, so with the base wrong it does not boot. It dies again when
  rerun alone, and the run with no mutant after that rerun passes. Each of its
  real passes leaves
  Stryker's own time for its run with no mutant and runner.mjs's monotonic one, and the two agree, so a sound run is
  never taken for a clock step. The same file checks that an unknown
  base and a pattern that makes no mutant both end NO RESULT, exit 2, and that a glob, a missing file, a pattern with
  columns, a file holding a line break the gate does not count, a file in src that git ignores or that sits in an
  untracked repository, src/utils/dataRoot.ts and the suite's own helpers/env.ts and vitest.config.ts are refused (each
  with a stand-in for vitest that does not exist, so a refusal that broke would run no test).
- Gate runs on a stand-in for vitest (every mutant times out) end NO RESULT: when the run with no mutant after the
  reruns fails, with every timeout the reruns confirmed listed as inconclusive (that run also adds a file and stamps
  test/node_modules' lockfile anew, as an install would, and the verdict names both as changed); when it passes past
  the reruns' budget;
  and when the target (a throwaway untracked file) gains a way to `/data` during pass A, which pass A2's run with no
  mutant refuses, or during pass A2's reruns, which the run with no mutant after them refuses. Each is run with a
  mutant id left in the env, which the gate ignores.
- integration/mutationResumeGate.test.ts (in the gate project, out of the fast tier, as its gate runs take a quarter of an hour and
  every fast test file whose processes reach mutated src runs in pass A of each such mutant) runs the gate on a
  stand-in for vitest on a throwaway untracked file, in a run that reaches every stage. The stand-in's runs with no
  mutant leave reach as record dirs, one per test file, and reports that time each file, so each mutant run takes the
  files that reached it: pass A kills, and runs that go past the runner's bound built from their file's cost end as
  timeouts with the bound mark (the stand-in's pass A run with no mutant waits 15 s before its clock starts, so
  Stryker's own limit on a mutant's run, twice that run plus 10 s, is at least 40 s, about 25 s past the runner's bound
  of 3 times the file's cost of a few ms plus 15 s; a slow run lasts 60 s, past both, and an ordinary one 500 ms; each
  report's file times end before the stand-in writes it, as a real report's do, since a last file that ends after the
  runner's clock reading leaves no costs and so no bound); each a2 rerun kills, each set of files those reruns took fails with no mutant in
  `alone-a2/`; in pass B, which runs by reach on integration files, the mutant no file reached survives as unreached
  and the others die, and their kills repeat in `b2-1/`. A whole run gives the reference. Then four runs are each
  killed, one inside pass A, one inside `alone-a2/` after a set failed and before the next set ran, one inside `b/`
  after the unreached mutant's result, and one inside `b2-1/`, and resumed to the end: each gives every mutant the
  outcome the whole run gives and the same verdict, runs nothing of a stage the stopped run finished, runs no item
  the stopped stage had saved (it counts the stand-in's runs), takes over the killed run's lock.json and runs on the
  saved seed. The pass A continuation `a-r1/` bounds its slow runs by the costs of its own run with no mutant; the
  pass B one keeps the unreached result with its label and runs each other survivor on the one file the reach in
  `b-r1/` names, where the ids name other mutants than in `b/`. It also shows each refusal: a file's content or time changed, a file added, a
  package lock changed, no or an unreadable run.json, another Node binary (version or path), another stand-in for
  vitest, another scope, and `--base` or `--mutate` with `--resume`; then a resume of a run stopped before it saved a
  plan runs pass A whole and goes on to the end, a resume of that finished run reads every stage back and runs
  nothing, and copies of it with a result twice, a status Stryker never reports, a stage dir the walk does not reach,
  results with no plan.json, or done.json over a stage with a result gone are each refused.
  unit/mutationResume.test.ts tests the library: how the saved lines are read, a stage that finished read back, one
  that stopped left with only its unsaved items, each problem that refuses a resume, the reporter's lines, and the lock
  (a live process's refuses a resume, a dead one's is taken over).
- The bite fails when the plumbing breaks: with the active mutant dropped from the child's env the child-only mutants
  survive, and with the scenario loading another checkout's dist pass B refuses at its first run.

## Not yet covered

- The old harnesses (fp_harness.js and its children) hard-code the main checkout's path, so pass B cannot run them: in a
  sandbox they would load an unmutated dist. Until they take the bot root from their own place or an env variable
  (VERIFY.md section 11, step 2), code that only they reach keeps the dist mutation scripts (mut_*).
- src/index.ts pins its alias base to /app/dist: a child scenario that boots the parent process from a sandbox needs that
  base to come from the file's own place first.
- Browser views are never mutated (no render tests yet).
- The CLI (src/cli) falls back to 127.0.0.1:8080 (WEBUI_PORT, which the scrub takes out) and to the manager's 8090,
  where a developer's own bot and manager listen and take a loopback request unasked. No test runs the CLI yet; one
  that does must give it a port of its own.
