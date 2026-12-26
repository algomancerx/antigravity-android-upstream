"""
Scheduler module for Antigravity v2 daemon.
Handles cron parsing, delay/interval duration calculations, DNS resolv.conf
guarding, background conversation turn-completion notifications, and the primary
daemon ticking loop.
"""

import os
import re
import copy
import json
import time
import threading
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

from .executor import (
    log,
    notify,
    load_tasks,
    update_tasks,
    execute_action_async,
    HOME,
    PID_FILE,
    STOP_EVENT,
)
from .triggers import (
    check_github_repo,
    check_file_watcher,
    check_battery_condition,
    start_webhook_listener,
)

RESOLV_CONF_PATH = os.path.join(HOME, "etc", "resolv.conf")
GATEWAY_PORT_PATH = os.path.join(HOME, "logs", "gateway.port")
BRAIN_DIR = os.path.join(HOME, ".gemini", "antigravity-app", "brain")
_BRAIN_SUFFIX = os.path.join("*", ".system_generated", "logs", "transcript.jsonl")
BRAIN_GLOB = os.path.join(BRAIN_DIR, _BRAIN_SUFFIX)
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\([^\)]+\)")
_WS_RE = re.compile(r"\s+")

PROBE_EXECUTOR = ThreadPoolExecutor(max_workers=2, thread_name_prefix="agy_probe")


def _post_gateway_notification(title, message, tag="agy_turn_done"):
    """Post a clickable native Android notification via agy-notify (AgyClickableNotify DEX helper)."""
    notify(title, message, tag=tag)


def _guard_resolv_conf(state):
    """Ensure NetworkConfigWriter never leaves resolv.conf without 1.1.1.1 / 8.8.8.8."""
    try:
        st = os.stat(RESOLV_CONF_PATH)
        if st.st_mtime == state.get("resolv_mtime"):
            return
        with open(RESOLV_CONF_PATH, "r", encoding="utf-8", errors="ignore") as f:
            content = f.read()
        if "1.1.1.1" not in content or "timeout:1 attempts:1" in content:
            lines = [
                l.strip() for l in content.splitlines()
                if l.strip().startswith("nameserver ") and "1.1.1.1" not in l and "8.8.8.8" not in l
            ]
            new_lines = [
                "options timeout:2 attempts:3 rotate",
                "nameserver 1.1.1.1",
                "nameserver 8.8.8.8",
            ] + lines
            tmp_path = RESOLV_CONF_PATH + ".agy_tmp"
            with open(tmp_path, "w", encoding="utf-8") as f:
                f.write("\n".join(new_lines) + "\n")
            os.replace(tmp_path, RESOLV_CONF_PATH)
            log("Restored resilient DNS fallback (1.1.1.1, 8.8.8.8) in etc/resolv.conf")
        state["resolv_mtime"] = os.stat(RESOLV_CONF_PATH).st_mtime
    except Exception:
        pass


def _read_last_jsonl_record(path):
    """Read the last JSON line of a transcript.jsonl file in O(1) seek time."""
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            if size == 0:
                return None
            read_len = min(size, 65536)
            f.seek(size - read_len)
            chunk = f.read(read_len).decode("utf-8", errors="replace")
            lines = [l.strip() for l in chunk.splitlines() if l.strip()]
            for line in reversed(lines):
                if line.startswith("{") and line.endswith("}"):
                    try:
                        return json.loads(line)
                    except Exception:
                        continue
    except Exception:
        pass
    return None


def _resolve_brain_dir():
    if BRAIN_GLOB.endswith(_BRAIN_SUFFIX):
        return BRAIN_GLOB[: -len(_BRAIN_SUFFIX)].rstrip(os.sep) or os.sep
    return BRAIN_DIR


def _check_conversation_turns(state):
    """Watch active transcript.jsonl files and notify when an agent turn completes."""
    mtimes = state.setdefault("transcript_mtimes", {})
    working = state.setdefault("working_convos", set())
    notified_steps = state.setdefault("notified_steps", {})
    initialized = state.get("transcript_initialized", False)
    brain_dir = _resolve_brain_dir()
    seen = set()

    try:
        entries = os.scandir(brain_dir)
    except OSError:
        mtimes.clear()
        notified_steps.clear()
        working.clear()
        state["transcript_initialized"] = True
        return

    with entries:
        for entry in entries:
            if entry.name.startswith("."):
                continue
            try:
                if not entry.is_dir(follow_symlinks=False):
                    continue
            except OSError:
                continue

            path = os.path.join(entry.path, ".system_generated", "logs", "transcript.jsonl")
            try:
                st = os.stat(path)
            except OSError:
                continue

            seen.add(path)
            sig = (st.st_mtime_ns, st.st_size)
            if mtimes.get(path) == sig:
                continue
            mtimes[path] = sig

            rec = _read_last_jsonl_record(path)
            if not rec:
                continue

            step_idx = rec.get("step_index", -1)
            step_type = rec.get("type", "")
            status = rec.get("status", "")
            tool_calls = rec.get("tool_calls") or []
            tool_names = [tc.get("name", "") for tc in tool_calls if isinstance(tc, dict)]

            if not initialized:
                notified_steps[path] = step_idx
                if step_type == "USER_INPUT" or (step_type == "PLANNER_RESPONSE" and tool_names and "ask_question" not in tool_names):
                    working.add(path)
                continue

            if step_type == "USER_INPUT" or (step_type == "PLANNER_RESPONSE" and tool_names and "ask_question" not in tool_names) or step_type == "GENERIC":
                working.add(path)
            elif step_type == "PLANNER_RESPONSE" and status == "DONE":
                if "ask_question" in tool_names and notified_steps.get(path) != step_idx:
                    notified_steps[path] = step_idx
                    working.discard(path)
                    _post_gateway_notification(
                        "Antigravity: Input Needed",
                        "The agent has a question and is waiting for your response.",
                        tag="agy_turn_done",
                    )
                elif not tool_names and (path in working or notified_steps.get(path, -1) < step_idx):
                    notified_steps[path] = step_idx
                    working.discard(path)
                    raw_text = (rec.get("content") or "").strip().replace("\n", " ")
                    raw_text = _MD_LINK_RE.sub(r"\1", raw_text)
                    raw_text = raw_text.replace("**", "").replace("__", "").replace("`", "")
                    raw_text = _WS_RE.sub(" ", raw_text).strip()
                    preview = raw_text[:140] + ("..." if len(raw_text) > 140 else "")
                    if not preview:
                        preview = "Agent finished working and replied in chat."
                    _post_gateway_notification(
                        "Antigravity: Task Complete",
                        preview,
                        tag="agy_turn_done",
                    )

    # Prune deleted conversations to prevent unbounded memory growth.
    if len(mtimes) != len(seen):
        for stale in list(mtimes.keys()):
            if stale not in seen:
                del mtimes[stale]
                notified_steps.pop(stale, None)
                working.discard(stale)
    if len(notified_steps) > len(seen):
        for stale in list(notified_steps.keys()):
            if stale not in seen:
                del notified_steps[stale]
    if working and len(working) > len(seen):
        working.intersection_update(seen)

    state["transcript_initialized"] = True


def read_daemon_pid():
    try:
        with open(PID_FILE, "r", encoding="utf-8") as f:
            raw = f.read().strip()
        try:
            value = json.loads(raw)
            return int(value.get("pid", 0)) if isinstance(value, dict) else int(value)
        except (ValueError, TypeError, Exception):
            return 0
    except (OSError, ValueError):
        return 0


def parse_duration(s):
    s = str(s).strip()
    if s.endswith("h"):
        return int(float(s[:-1]) * 3600)
    elif s.endswith("m"):
        return int(float(s[:-1]) * 60)
    elif s.endswith("s"):
        return int(float(s[:-1]))
    return int(s)


def _match_cron_field(val, pattern, min_val, max_val):
    pattern = pattern.strip()
    if pattern == "*":
        return True
    for part in pattern.split(","):
        part = part.strip()
        if not part:
            continue
        if "/" in part:
            subparts = part.split("/", 1)
            step = int(subparts[1])
            if subparts[0] == "*":
                if (val - min_val) % step == 0:
                    return True
            else:
                start = int(subparts[0])
                if val >= start and (val - start) % step == 0:
                    return True
        elif "-" in part:
            start, end = part.split("-", 1)
            if int(start) <= val <= int(end):
                return True
        else:
            if int(part) == val:
                return True
    return False


def matches_cron(cron_expr, dt=None):
    """
    Checks if datetime dt matches the 5-field cron:
    minute (0-59), hour (0-23), day of month (1-31), month (1-12), day of week (0-6, 0=Sun).
    """
    if dt is None:
        dt = datetime.now()
    fields = cron_expr.strip().split()
    if len(fields) != 5:
        return False
    m, h, dom, mon, dow = fields

    if not _match_cron_field(dt.minute, m, 0, 59):
        return False
    if not _match_cron_field(dt.hour, h, 0, 23):
        return False
    if not _match_cron_field(dt.day, dom, 1, 31):
        return False
    if not _match_cron_field(dt.month, mon, 1, 12):
        return False
    cron_dow = (dt.weekday() + 1) % 7
    if not _match_cron_field(cron_dow, dow, 0, 6):
        return False
    return True


def _dispatch_github_probe(task, endpoint, pstate, in_flight, probe_lock):
    task_id = task.get("id", "unknown")
    count_key = f"last_{endpoint}_count"
    task_copy = copy.deepcopy(task)
    probe_trigger = copy.deepcopy(task.get("trigger", {}))
    probe_trigger["last_check_ts"] = pstate.get("last_check_ts", probe_trigger.get("last_check_ts", 0))
    probe_trigger["fail_count"] = pstate.get("fail_count", 0)
    prev_count = probe_trigger.get(count_key)

    def _run():
        try:
            fired = check_github_repo(probe_trigger, endpoint)
            with probe_lock:
                pstate["last_check_ts"] = probe_trigger.get("last_check_ts", time.time())
                pstate["fail_count"] = probe_trigger.get("fail_count", 0)
                if "next_check_ts" in probe_trigger:
                    pstate["next_check_ts"] = probe_trigger["next_check_ts"]
                else:
                    pstate.pop("next_check_ts", None)

            new_count = probe_trigger.get(count_key)
            if new_count != prev_count:
                def _persist(all_tasks):
                    for t in all_tasks:
                        if t.get("id") == task_id:
                            t.setdefault("trigger", {})[count_key] = new_count
                            return True
                    return False

                update_tasks(_persist)

            if fired:
                execute_action_async(task_copy)
        except Exception as e:
            log(f"GitHub probe worker error for task [{task_id}]: {e}")
        finally:
            with probe_lock:
                in_flight.discard(task_id)

    PROBE_EXECUTOR.submit(_run)


def _dispatch_battery_probe(task, pstate, in_flight, probe_lock):
    task_id = task.get("id", "unknown")
    task_copy = copy.deepcopy(task)
    probe_trigger = copy.deepcopy(task.get("trigger", {}))

    def _run():
        try:
            fired = check_battery_condition(probe_trigger)
            with probe_lock:
                pstate["last_check_ts"] = time.time()
            if fired:
                def _disable(all_tasks):
                    for t in all_tasks:
                        if t.get("id") == task_id:
                            t["enabled"] = False
                            return True
                    return False

                update_tasks(_disable)
                execute_action_async(task_copy)
        except Exception as e:
            log(f"Battery probe worker error for task [{task_id}]: {e}")
        finally:
            with probe_lock:
                in_flight.discard(task_id)

    PROBE_EXECUTOR.submit(_run)


def run_scheduler_tick(watcher_state, webhook_threads=None):
    """Execute one non-blocking scheduler tick."""
    if webhook_threads is None:
        webhook_threads = {}

    _guard_resolv_conf(watcher_state)
    _check_conversation_turns(watcher_state)

    poll_state = watcher_state.setdefault("poll_state", {})
    in_flight = watcher_state.setdefault("in_flight_probes", set())
    probe_lock = watcher_state.setdefault("probe_lock", threading.Lock())

    tasks = load_tasks()
    now = time.time()
    now_dt = datetime.now()
    task_updates = {}
    active_ids = set()

    for task in tasks:
        task_id = task.get("id")
        if task_id is not None:
            active_ids.add(task_id)
        if not task.get("enabled", True):
            continue

        trigger = task.get("trigger", {})
        ttype = trigger.get("type", "delay")
        should_run = False

        if ttype in ("once", "delay"):
            run_at = trigger.get("run_at", 0)
            if now >= run_at and not task.get("executed", False):
                should_run = True
                task["executed"] = True
                task["enabled"] = False
                task_updates[task_id] = {"task": {"executed": True, "enabled": False}}

        elif ttype == "interval":
            interval = trigger.get("interval_sec", 300)
            last_run = trigger.get("last_run", 0)
            if (now - last_run) >= interval:
                should_run = True
                trigger["last_run"] = now
                task_updates[task_id] = {"trigger": {"last_run": now}}

        elif ttype == "cron":
            cron_expr = trigger.get("cron", "")
            last_min_ts = trigger.get("last_cron_min", 0)
            curr_min_ts = int(now // 60)
            if curr_min_ts > last_min_ts:
                if matches_cron(cron_expr, now_dt):
                    should_run = True
                    trigger["last_cron_min"] = curr_min_ts
                    task_updates[task_id] = {"trigger": {"last_cron_min": curr_min_ts}}

        elif ttype in ("github_pr", "github_issue"):
            interval = trigger.get("interval_sec", 180)
            pstate = poll_state.setdefault(task_id, {})
            last_check = pstate.get("last_check_ts", trigger.get("last_check_ts", 0))
            next_check = pstate.get("next_check_ts")
            due = (now >= next_check) if next_check is not None else ((now - last_check) >= interval)
            if due:
                with probe_lock:
                    if task_id not in in_flight:
                        in_flight.add(task_id)
                        pstate["last_check_ts"] = now
                        endpoint = "pulls" if ttype == "github_pr" else "issues"
                        _dispatch_github_probe(task, endpoint, pstate, in_flight, probe_lock)

        elif ttype == "watch_file":
            interval = trigger.get("interval_sec", 15)
            pstate = poll_state.setdefault(task_id, {})
            last_check = pstate.get("last_check_ts", trigger.get("last_check_ts", 0))
            if (now - last_check) >= interval:
                pstate["last_check_ts"] = now
                prev_mtime = trigger.get("last_mtime", 0)
                if check_file_watcher(trigger):
                    should_run = True
                new_mtime = trigger.get("last_mtime", 0)
                if new_mtime != prev_mtime:
                    task_updates.setdefault(task_id, {}).setdefault("trigger", {})["last_mtime"] = new_mtime

        elif ttype == "battery":
            interval = trigger.get("interval_sec", 300)
            pstate = poll_state.setdefault(task_id, {})
            last_check = pstate.get("last_check_ts", trigger.get("last_check_ts", 0))
            if (now - last_check) >= interval:
                with probe_lock:
                    if task_id not in in_flight:
                        in_flight.add(task_id)
                        pstate["last_check_ts"] = now
                        _dispatch_battery_probe(task, pstate, in_flight, probe_lock)

        elif ttype == "webhook":
            port = trigger.get("port", 45199)
            if port not in webhook_threads:
                t = threading.Thread(target=start_webhook_listener, args=(port,), daemon=True)
                t.start()
                webhook_threads[port] = t

        if should_run:
            execute_action_async(task)

    # Prune volatile poll state for deleted tasks.
    if len(poll_state) > len(active_ids):
        for stale_id in list(poll_state.keys()):
            if stale_id not in active_ids:
                with probe_lock:
                    if stale_id not in in_flight:
                        poll_state.pop(stale_id, None)

    if task_updates:
        def _apply_updates(all_tasks):
            mutated = False
            for t in all_tasks:
                upd = task_updates.get(t.get("id"))
                if not upd:
                    continue
                if "task" in upd:
                    t.update(upd["task"])
                    mutated = True
                if "trigger" in upd:
                    t.setdefault("trigger", {}).update(upd["trigger"])
                    mutated = True
            return mutated

        update_tasks(_apply_updates)


def daemon_loop():
    """Main scheduler ticking loop."""
    log("Antigravity background micro-daemon loop started (with DNS guard & turn notifier).")
    webhook_threads = {}
    watcher_state = {}

    while not STOP_EVENT.is_set():
        try:
            run_scheduler_tick(watcher_state, webhook_threads)
        except Exception as e:
            log(f"Daemon scheduler error: {e}")

        STOP_EVENT.wait(5)
    try:
        if read_daemon_pid() == os.getpid():
            os.unlink(PID_FILE)
    except OSError:
        pass
    log("Antigravity background micro-daemon stopped.")
