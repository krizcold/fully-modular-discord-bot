#!/bin/sh

set -e

echo "Starting Discord bot..."

# Ensure mount points exist (bind-mounted dirs may be created empty on first boot)
mkdir -p /app/custom /app/dist /data /data/appstore-modules

# Seed /app/custom from baked /app/custom-seed if the bind mount is empty
if [ -d /app/custom-seed ] && [ -z "$(ls -A /app/custom 2>/dev/null)" ]; then
    echo "Seeding /app/custom from /app/custom-seed..."
    cp -a /app/custom-seed/. /app/custom/ 2>/dev/null || true
fi

# Read image-version.json (baked) and applied-version.json (persistent)
IMAGE_BUILD_ID=$(node -e "try{console.log(require('/app/image-version.json').buildId||'')}catch(e){console.log('')}" 2>/dev/null || echo "")
APPLIED_BUILD_ID=$(node -e "try{console.log(require('/data/applied-version.json').buildId||'')}catch(e){console.log('')}" 2>/dev/null || echo "")

if [ -z "$IMAGE_BUILD_ID" ]; then
    echo "ERROR: /app/image-version.json missing or invalid"
    exit 1
fi

echo "Image buildId:   $IMAGE_BUILD_ID"
echo "Applied buildId: ${APPLIED_BUILD_ID:-<none>}"

BUILD_COMPLETE_ID=$(cat /app/dist/.build-complete 2>/dev/null || echo "")

# An App Store change that a stop cut off left a module's new or previous folder beside the modules
for left in /data/appstore-modules/.*.module-new /data/appstore-modules/.*.module-old; do
    if [ -d "$left" ]; then
        # The note comes before the move: an earlier start that could not finish the change built without the module
        node -e "
            const utils = '/app/dist-base/bot/internalSetup/utils';
            const { openChangeNote } = require(utils + '/moduleChangeNote.js');
            require(utils + '/moduleSwap.js').finishModuleSwaps('/data/appstore-modules', '/data/global/appstore/installed.json', module => openChangeNote('/app/dist', module));
        " ||
            echo "[Build] The App Store change that was cut off could not be finished; the next start tries again"
        break
    fi
done

# The note of an App Store change whose module the bot has not compiled into /app/dist
MODULE_CHANGE=0
for note in /app/dist/.module-change-*; do
    if [ -e "$note" ]; then
        MODULE_CHANGE=1
        break
    fi
done

SAFE_MODE_MARKER=/data/build-safe-mode.json
SAFE_MODE_BUILD=0
MERGED=0
MERGE_FAIL_REASON=""

# /app/dist-base is the image's own compile of /app/src, with tsc's incremental record
stage_image() {
    rm -rf /app/build /app/dist
    mkdir -p /app/build /app/dist
    echo "[Build] Copying /app/src -> /app/build and /app/dist-base -> /app/dist"
    cp -a /app/src/. /app/build/
    cp -a /app/dist-base/. /app/dist/
}

# The files under /app/custom that the image's seed does not hold, except bot/internalSetup and what a cut rollback left
added_custom_files() {
    [ -d /app/custom ] || return 0
    cd /app/custom || return 1
    found=$(find . \( -type d -path "./bot/internalSetup" -o -name ".*.rollback-new" -o -name ".*.rollback-old" \) -prune -o -type f -print) || return 1
    printf '%s\n' "$found" | while IFS= read -r relpath; do
        relpath="${relpath#./}"
        [ -e "/app/custom-seed/$relpath" ] || printf '%s\n' "$relpath"
    done
}

# Called in an "if", where set -e does not apply: every step answers its own failure
merge_added() {
    CUSTOM_FILES=$(added_custom_files) || { MERGE_FAIL_REASON="/app/custom could not be read"; return 1; }
    if [ -n "$CUSTOM_FILES" ]; then
        echo "[Build] Applying /app/custom overlay (skipping bot/internalSetup)"
        MERGED=1
        printf '%s\n' "$CUSTOM_FILES" | while IFS= read -r relpath; do
            target="/app/build/$relpath"
            mkdir -p "$(dirname "$target")" && cp -a "/app/custom/$relpath" "$target" || exit 1
        done || { MERGE_FAIL_REASON="A file of /app/custom could not be copied to /app/build"; return 1; }
    fi

    find /data/appstore-modules/ > /dev/null || { MERGE_FAIL_REASON="/data/appstore-modules could not be read"; return 1; }
    for moddir in /data/appstore-modules/*/; do
        [ -d "$moddir" ] || continue
        [ "$MERGED" -eq 1 ] || echo "[Build] Merging /data/appstore-modules -> /app/build/bot/modules"
        MERGED=1
        modname=$(basename "$moddir")
        if [ -d "/app/dist/bot/modules/$modname" ]; then
            # tsc does not write a file its record lists as written, so the record goes with the replaced module's files
            rm -rf "/app/dist/.tsbuildinfo" "/app/dist/bot/modules/$modname"
        fi
        mkdir -p /app/build/bot/modules &&
            rm -rf "/app/build/bot/modules/$modname" &&
            cp -a "$moddir" "/app/build/bot/modules/" ||
            { MERGE_FAIL_REASON="The module $modname could not be copied to /app/build"; return 1; }
    done
}

compile_merged() {
    echo "[Build] Compiling TypeScript"
    TSC_EXIT=0
    TSC_OUTPUT=$(cd /app && /app/node_modules/.bin/tsc -p /app/tsconfig.json 2>&1) || TSC_EXIT=$?
    [ -z "$TSC_OUTPUT" ] || printf '%s\n' "$TSC_OUTPUT"
    if [ "$TSC_EXIT" -ne 0 ]; then
        MERGE_FAIL_REASON=$(printf '%s\n' "$TSC_OUTPUT" | grep -m 1 'error TS')
        [ -n "$MERGE_FAIL_REASON" ] || MERGE_FAIL_REASON="The TypeScript compiler ended with code $TSC_EXIT and named no error"
        return 1
    fi

    echo "[Build] Copying non-TypeScript assets to /app/dist"
    (
        cd /app/build || exit 1
        find . -type f \( -name "*.js" -o -name "*.json" -o -name "*.css" -o -name "*.html" -o -name "*.jsx" \) | while IFS= read -r f; do
            target="/app/dist/${f#./}"
            mkdir -p "$(dirname "$target")" && cp "$f" "$target" || exit 1
        done
    ) || { MERGE_FAIL_REASON="The merged files that are not TypeScript could not be copied to /app/dist"; return 1; }
}

build_merged() {
    merge_added || return 1
    if [ "$MERGED" -eq 0 ]; then
        echo "[Build] No module or custom file to merge: starting the image's own compile"
        return 0
    fi
    compile_merged
}

if [ "$MODULE_CHANGE" -eq 1 ] || [ "$IMAGE_BUILD_ID" != "$APPLIED_BUILD_ID" ] || [ "$BUILD_COMPLETE_ID" != "$IMAGE_BUILD_ID" ] || [ ! -s /app/dist/index.js ]; then
    if [ "$MODULE_CHANGE" -eq 1 ]; then
        echo "[Build] an App Store module changed and no compile of it is on disk whole; rebuilding /app/build and /app/dist"
        # The mark goes first: a power cut while /app/dist is removed could take the note and leave the mark
        rm -f /app/dist/.build-complete
        echo "[Build] Waiting for the disk to write /app/dist"
        sync -f /app/dist || echo "[Build] can't confirm that the removal of /app/dist/.build-complete is on disk; a power cut during this build can bring it back, and the next start then uses what is in /app/dist"
    else
        if [ "$IMAGE_BUILD_ID" = "$APPLIED_BUILD_ID" ]; then
            echo "[Build] the previous build is not on disk whole; rebuilding"
        fi
        echo "[Build] buildId mismatch or /app/dist incomplete - rebuilding /app/build and /app/dist"
    fi
    rm -f /data/applied-version.json

    stage_image

    if ! build_merged; then
        SAFE_MODE_BUILD=1
        echo ""
        echo "############################################################"
        echo "##  BUILD FAILED - STARTING WITHOUT WHAT WAS ADDED        ##"
        echo "############################################################"
        echo "##  Reason: $MERGE_FAIL_REASON"
        echo "##  The added files could not be merged into the image's  ##"
        echo "##  sources and built. This start leaves out:             ##"
        echo "##    /app/custom                                         ##"
        echo "##    /data/appstore-modules                              ##"
        echo "##                                                        ##"
        echo "##  Fix what the reason names, then restart the           ##"
        echo "##  container.                                            ##"
        echo "############################################################"
        echo ""

        node -e "const fs=require('fs');fs.writeFileSync('/data/build-safe-mode.json',JSON.stringify({reason:process.argv[1],timestamp:new Date().toISOString()},null,2)+'\n');" "$MERGE_FAIL_REASON" || true

        stage_image
    fi

    # /data too: the removal of applied-version.json has to be on disk before .build-complete of a build that failed to merge
    echo "[Build] Waiting for the disk to write /app/build, /app/dist and /data"
    if sync -f /app/build /app/dist /data; then
        if [ "$SAFE_MODE_BUILD" -eq 0 ]; then
            echo "[Build] Writing /data/applied-version.json"
            cp /app/image-version.json /data/applied-version.json.tmp
            echo "[Build] Waiting for the disk to write /data/applied-version.json.tmp"
            sync -f /data/applied-version.json.tmp || echo "[Build] can't confirm that /data/applied-version.json is on disk; if a power cut loses it, the next start builds again"
            mv /data/applied-version.json.tmp /data/applied-version.json
        fi

        printf '%s' "$IMAGE_BUILD_ID" > /app/dist/.build-complete
        echo "[Build] Waiting for the disk to write /app/dist/.build-complete and /data"
        sync -f /app/dist/.build-complete /data || echo "[Build] can't confirm that the marks of this build are on disk; if a power cut loses them, the next start builds again"

        echo "[Build] Refresh complete"
    else
        echo "[Build] can't confirm that this build is on disk, so it is not marked as complete: the bot starts with it, and the next start builds again"
    fi
else
    echo "[Build] buildId match - reusing existing /app/build and /app/dist"
fi

if [ "$SAFE_MODE_BUILD" -eq 0 ]; then
    rm -f "$SAFE_MODE_MARKER"
fi

# Safety check (crash loop guard)
echo "Running safety check..."
set +e
if [ "$(id -u)" = "0" ]; then
    runuser -u node -- node /app/safety-check.js
else
    node /app/safety-check.js
fi
SAFETY_EXIT_CODE=$?
set -e

if [ "$SAFETY_EXIT_CODE" -eq 2 ]; then
    echo ""
    echo "============================================"
    echo "      SAFE MODE ENABLED - Bot disabled"
    echo "============================================"
    echo ""
    echo "Starting Web-UI only..."
    cd /app
    if [ "$(id -u)" = "0" ]; then
        exec runuser -u node -- node dist/index.js --safe-mode
    else
        exec node dist/index.js --safe-mode
    fi
elif [ "$SAFETY_EXIT_CODE" -ne 0 ]; then
    echo "ERROR: Safety check failed with code $SAFETY_EXIT_CODE"
    exit 1
fi

# Persistent runtime data
mkdir -p /data/dist/bot
if [ "$(id -u)" = "0" ]; then
    chown -R node:node /data/dist 2>/dev/null || true
fi

cd /app

RECORD_CRASH_JS='
const fs=require("fs");
const P=(process.env.SMDB_GUARD_DIR||"/data")+"/update-safety.json";
const D={safeMode:false,maxConsecutiveCrashes:3,crashWindowMs:300000,crashCount:0,crashHistory:[],lastSuccessfulStart:null,currentVersion:null};
let c={...D};
try{c={...D,...JSON.parse(fs.readFileSync(P,"utf8"))}}catch(e){}
const rec={timestamp:Date.now(),exitCode:Number(process.argv[1]),signal:null,errorMessage:"Main process exited unexpectedly"};
c.crashHistory.push(rec);
c.crashCount=(c.crashCount||0)+1;
fs.writeFileSync(P,JSON.stringify(c,null,2));
try{
  fs.mkdirSync("/data/crash-logs",{recursive:true});
  fs.writeFileSync("/data/crash-logs/crash-"+new Date(rec.timestamp).toISOString().replace(/:/g,"-")+".json",JSON.stringify(rec,null,2));
}catch(e){}
'

record_main_crash() {
    if [ "$(id -u)" = "0" ]; then
        runuser -u node -- node -e "$RECORD_CRASH_JS" "$1" || true
    else
        node -e "$RECORD_CRASH_JS" "$1" || true
    fi
}

CHILD_PID=""
TERM_REQUESTED=0

on_term() {
    TERM_REQUESTED=1
    if [ -n "$CHILD_PID" ]; then
        kill -TERM "$CHILD_PID" 2>/dev/null || true
    fi
}

trap on_term TERM INT

# Run node as a child (not exec) so a main-process crash can be recorded
# for safety-check.js before the container exits
if [ "$(id -u)" = "0" ]; then
    echo "Starting bot as node user..."
    runuser -u node -- node dist/index.js &
else
    node dist/index.js &
fi
CHILD_PID=$!

set +e
wait "$CHILD_PID"
EXIT_CODE=$?
# A trapped signal interrupts wait before the child exits; wait again for the real status
while kill -0 "$CHILD_PID" 2>/dev/null; do
    wait "$CHILD_PID"
    EXIT_CODE=$?
done

if [ "$EXIT_CODE" -ne 0 ] && [ "$TERM_REQUESTED" -eq 0 ]; then
    echo "Main process crashed with exit code $EXIT_CODE - recording crash"
    record_main_crash "$EXIT_CODE"
fi

exit "$EXIT_CODE"
