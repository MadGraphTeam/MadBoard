"""API routes for MadBoard backend."""

import gzip
import json
import os
import queue as _queue
import re
import shutil
import subprocess as _subprocess
import threading as _threading
import time
import uuid as _uuid

from flask import (
    Blueprint,
    Response,
    current_app,
    request,
    send_file,
    stream_with_context,
)

api_bp = Blueprint("api", __name__)


# ── MadGraph task registry ────────────────────────────────────────────────────


class _Task:
    def __init__(self, task_id, name):
        self.id = task_id
        self.name = name
        self.status = "running"
        self._lines = []
        self._subscribers = []
        self._lock = _threading.Lock()
        self._proc = None

    def set_proc(self, proc):
        with self._lock:
            self._proc = proc

    def abort(self):
        with self._lock:
            proc = self._proc
        if proc and proc.poll() is None:
            proc.terminate()

    def add_line(self, line):
        with self._lock:
            self._lines.append(line)
            for q in self._subscribers:
                q.put({"line": line})

    def finish(self, status):
        with self._lock:
            self.status = status
            self._proc = None
            for q in self._subscribers:
                q.put({"done": True, "status": status})
            self._subscribers.clear()

    def subscribe(self):
        q = _queue.Queue()
        with self._lock:
            for line in self._lines:
                q.put({"line": line})
            if self.status != "running":
                q.put({"done": True, "status": self.status})
            else:
                self._subscribers.append(q)
        return q

    def unsubscribe(self, q):
        with self._lock:
            try:
                self._subscribers.remove(q)
            except ValueError:
                pass


_tasks: dict[str, _Task] = {}
_tasks_lock = _threading.Lock()


@api_bp.route("/madgraph/status", methods=["GET"])
def madgraph_status():
    """Return the MadGraph executable and the directory being served."""
    path = current_app.config.get("MADGRAPH_PATH")
    return {
        "available": path is not None,
        "madgraph_path": os.path.abspath(path) if path else None,
        "working_directory": os.path.abspath("."),
    }, 200


@api_bp.route("/madgraph/models", methods=["GET"])
def get_models():
    """List the UFO models shipped next to the MadGraph executable."""
    path = current_app.config.get("MADGRAPH_PATH")
    if not path:
        return {"models": []}, 200
    # bin/madgraph -> the models directory of the same installation
    models_dir = os.path.join(os.path.dirname(os.path.dirname(path)), "models")
    if not os.path.isdir(models_dir):
        return {"models": []}, 200
    models = [
        entry.name
        for entry in os.scandir(models_dir)
        if entry.is_dir() and os.path.isfile(os.path.join(entry.path, "particles.py"))
    ]
    return {"models": sorted(models)}, 200


@api_bp.route("/madgraph/generate", methods=["POST"])
def madgraph_generate():
    """Start a MadGraph generate+output run and return a task ID."""
    path = current_app.config.get("MADGRAPH_PATH")
    if not path:
        return {"error": "MadGraph executable not available"}, 503

    data = request.json or {}
    # A process definition is one "generate" line plus any number of
    # "add process" lines; a single string stays valid as the one line
    processes = data.get("processes")
    if processes is None:
        processes = [data.get("process", "")]
    processes = [line.strip() for line in processes if line and line.strip()]
    model = (data.get("model") or "").strip()
    name = data.get("name", "").strip()

    if not processes or not name:
        return {"error": "process and name are required"}, 400

    task_id = str(_uuid.uuid4())
    task = _Task(task_id, name)
    with _tasks_lock:
        _tasks[task_id] = task

    commands = []
    if model:
        commands.append(f"import model {model}")
    commands.append(f"generate {processes[0]}")
    commands.extend(f"add process {line}" for line in processes[1:])
    commands.append(f"output {name}")
    stdin_input = "".join(f"{command}\n" for command in commands)

    def _run():
        try:
            proc = _subprocess.Popen(
                [path],
                stdin=_subprocess.PIPE,
                stdout=_subprocess.PIPE,
                stderr=_subprocess.STDOUT,
                text=True,
                bufsize=1,
            )
            task.set_proc(proc)
            proc.stdin.write(stdin_input)
            proc.stdin.close()
            for line in proc.stdout:
                task.add_line(line.rstrip("\n"))
            proc.wait()
            task.finish(
                "done"
                if proc.returncode == 0
                else "aborted" if proc.returncode < 0 else "error"
            )
        except Exception as exc:
            task.add_line(f"[error] {exc}")
            task.finish("error")

    _threading.Thread(target=_run, daemon=True).start()

    return {"task_id": task_id, "name": name}, 200


@api_bp.route("/madgraph/tasks", methods=["GET"])
def list_tasks():
    """List all MadGraph tasks and their statuses."""
    with _tasks_lock:
        result = [
            {"id": t.id, "name": t.name, "status": t.status} for t in _tasks.values()
        ]
    return {"tasks": result}, 200


@api_bp.route("/madgraph/tasks/<task_id>/stream", methods=["GET"])
def stream_task(task_id):
    """SSE stream of output lines for a MadGraph task."""
    with _tasks_lock:
        task = _tasks.get(task_id)
    if task is None:
        return {"error": "Task not found"}, 404

    q = task.subscribe()

    def _generate():
        try:
            while True:
                try:
                    event = q.get(timeout=30)
                except _queue.Empty:
                    yield ": heartbeat\n\n"
                    continue
                yield f"data: {json.dumps(event)}\n\n"
                if event.get("done"):
                    break
        finally:
            task.unsubscribe(q)

    resp = Response(
        stream_with_context(_generate()),
        content_type="text/event-stream",
    )
    resp.headers["Cache-Control"] = "no-cache"
    resp.headers["X-Accel-Buffering"] = "no"
    return resp


@api_bp.route("/madgraph/tasks/<task_id>/abort", methods=["POST"])
def abort_task(task_id):
    """Send SIGTERM to the subprocess backing a running task."""
    with _tasks_lock:
        task = _tasks.get(task_id)
    if task is None:
        return {"error": "Task not found"}, 404
    if task.status != "running":
        return {"error": "Task is not running"}, 409
    task.abort()
    return {"message": "Abort signal sent"}, 200


@api_bp.route("/processes/<process_name>/run", methods=["POST"])
def start_run(process_name):
    """Launch bin/generate_events -f inside the process directory."""
    process_dir = os.path.join(".", process_name)
    if not os.path.isdir(process_dir):
        return {"error": "Process not found"}, 404

    exe = os.path.join(process_dir, "bin", "generate_events")
    if not os.path.isfile(exe) or not os.access(exe, os.X_OK):
        return {"error": f"generate_events not found in {process_name}/bin/"}, 503

    task_id = str(_uuid.uuid4())
    task_name = f"{process_name} — run"
    task = _Task(task_id, task_name)
    with _tasks_lock:
        _tasks[task_id] = task

    abs_exe = os.path.abspath(exe)
    abs_cwd = os.path.abspath(process_dir)

    def _run():
        try:
            proc = _subprocess.Popen(
                [abs_exe, "-f"],
                stdout=_subprocess.PIPE,
                stderr=_subprocess.STDOUT,
                text=True,
                bufsize=1,
                cwd=abs_cwd,
            )
            task.set_proc(proc)
            for line in proc.stdout:
                task.add_line(line.rstrip("\n"))
            proc.wait()
            task.finish(
                "done"
                if proc.returncode == 0
                else "aborted" if proc.returncode < 0 else "error"
            )
        except Exception as exc:
            task.add_line(f"[error] {exc}")
            task.finish("error")

    _threading.Thread(target=_run, daemon=True).start()
    return {"task_id": task_id, "name": task_name}, 200


@api_bp.route("/processes", methods=["GET"])
def get_processes():
    """Get list of processes with their runs."""
    processes = []
    for process_dir in os.scandir("."):
        if not process_dir.is_dir():
            continue
        if not os.path.isfile(os.path.join(process_dir.path, "Cards", "run_card.toml")):
            continue
        events_dir = os.path.join(process_dir.path, "Events")
        runs = (
            [f.name for f in os.scandir(events_dir) if f.is_dir()]
            if os.path.isdir(events_dir)
            else []
        )
        processes.append(
            {
                "name": process_dir.name,
                "runs": sorted(runs),
            }
        )
    return {"processes": sorted(processes, key=lambda p: p["name"])}, 200


@api_bp.route("/processes/<process_name>", methods=["DELETE"])
def delete_process(process_name):
    """Delete a specific process."""
    if not process_name:
        return {"error": "Process name is required"}, 400
    process_dir = os.path.join(".", process_name)
    if not os.path.isdir(process_dir):
        return {"error": "Process not found"}, 404
    shutil.rmtree(process_dir)
    return {"message": "Process deleted successfully"}, 200


@api_bp.route("/processes/<process_name>/definition", methods=["GET"])
def get_process_definition(process_name):
    """Return the model and process lines a process was generated from."""
    process_dir = os.path.join(".", process_name)
    if not os.path.isdir(process_dir):
        return {"error": "Process not found"}, 404
    proc_card = os.path.join(process_dir, "Cards", "proc_card_mg5.dat")
    definition = {"model": None, "processes": []}
    if not os.path.isfile(proc_card):
        return definition, 200
    with open(proc_card, "r") as f:
        for line in f:
            line = line.split("#")[0].strip()
            if line.startswith("import model "):
                definition["model"] = line[len("import model ") :].strip()
            elif line.startswith("generate "):
                definition["processes"].append(line[len("generate ") :].strip())
            elif line.startswith("add process "):
                definition["processes"].append(line[len("add process ") :].strip())
    return definition, 200


@api_bp.route("/processes/<process_name>/cards", methods=["GET"])
def get_cards(process_name):
    """Get list of cards for a specific process."""
    cards = []
    process_dir = os.path.join(".", process_name)
    if not os.path.isdir(process_dir):
        return {"error": "Process not found"}, 404
    cards_dir = os.path.join(process_dir, "Cards")
    if not os.path.isdir(cards_dir):
        return {"error": "Cards directory not found"}, 404
    for card_file in os.scandir(cards_dir):
        if card_file.is_file():
            cards.append(card_file.name)
    return {"cards": sorted(cards)}, 200


@api_bp.route("/processes/<process_name>/cards/<card_name>", methods=["GET"])
def get_card(process_name, card_name):
    """Get a specific card for a process."""
    process_dir = os.path.join(".", process_name)
    if not os.path.isdir(process_dir):
        return {"error": "Process not found"}, 404
    cards_dir = os.path.join(process_dir, "Cards")
    if not os.path.isdir(cards_dir):
        return {"error": "Cards directory not found"}, 404
    card_path = os.path.join(cards_dir, card_name)
    if not os.path.isfile(card_path):
        return {"error": "Card not found"}, 404
    with open(card_path, "r") as f:
        content = f.read()
    return {"content": content}, 200


@api_bp.route("/processes/<process_name>/cards/<card_name>/download", methods=["GET"])
def download_card(process_name, card_name):
    """Download a specific card for a process."""
    process_dir = os.path.join(".", process_name)
    if not os.path.isdir(process_dir):
        return {"error": "Process not found"}, 404
    cards_dir = os.path.join(process_dir, "Cards")
    if not os.path.isdir(cards_dir):
        return {"error": "Cards directory not found"}, 404
    card_path = os.path.join(cards_dir, card_name)
    if not os.path.isfile(card_path):
        return {"error": "Card not found"}, 404
    return send_file(os.path.abspath(card_path), as_attachment=True)


@api_bp.route("/processes/<process_name>/cards/<card_name>", methods=["POST"])
def update_card(process_name, card_name):
    """Update a specific card for a process."""
    process_dir = os.path.join(".", process_name)
    if not os.path.isdir(process_dir):
        return {"error": "Process not found"}, 404
    cards_dir = os.path.join(process_dir, "Cards")
    if not os.path.isdir(cards_dir):
        return {"error": "Cards directory not found"}, 404
    card_path = os.path.join(cards_dir, card_name)
    if not os.path.isfile(card_path):
        return {"error": "Card not found"}, 404
    with open(card_path, "w") as f:
        f.write(request.json.get("content", ""))
    return {"message": "Card updated successfully"}, 200


# Javascript numbers cannot hold a 64 bit integer, so values that would lose
# digits on the way to the browser are sent as strings
MAX_EXACT_INT = 2**53 - 1


def stringify_big_ints(value):
    """Return value with integers too large for a JS number turned into text,
    at any depth: a run combined from cluster jobs lists the seed of each."""
    if isinstance(value, dict):
        return {key: stringify_big_ints(item) for key, item in value.items()}
    if isinstance(value, list):
        return [stringify_big_ints(item) for item in value]
    if (
        isinstance(value, int)
        and not isinstance(value, bool)
        and abs(value) > MAX_EXACT_INT
    ):
        return str(value)
    return value


def read_json_file(path):
    """Contents of a json file, or None if it is missing or not complete yet
    (not every writer replaces its file atomically)."""
    try:
        with open(path, "r") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


# The passes of a cluster run, as MadGraph7 names their job directories
CLUSTER_PASSES = ("train", "deploy")

# A job writes its info.json as "done" when its process ends, and its done
# file right after when it succeeded: without a done file for this long, the
# job has failed
FAILED_JOB_GRACE_SEC = 60

# What a cluster run needs of the info.json of each of its jobs, keyed by path
# and kept while the file is unchanged: a job's info.json holds megabytes of
# channels and histograms, read again on every poll otherwise
_job_summaries = {}
_job_summaries_lock = _threading.Lock()


def read_job_summary(path):
    """Status and event counts of a cluster job's info.json, with the time it
    was last written, or None while the job has not written it."""
    try:
        stat = os.stat(path)
    except OSError:
        return None
    key = (stat.st_mtime_ns, stat.st_size)
    with _job_summaries_lock:
        cached = _job_summaries.get(path)
    if cached and cached[0] == key:
        return cached[1]
    info = read_json_file(path)
    if not isinstance(info, dict):
        return None
    process = info.get("process") or {}
    summary = {"status": info.get("status"), "mtime": stat.st_mtime}
    for count in ("count_unweighted", "count_target"):
        if isinstance(process.get(count), (int, float)):
            summary[count] = process[count]
    with _job_summaries_lock:
        _job_summaries[path] = (key, summary)
    return summary


def latest_mtime(paths):
    """The time the most recently changed of paths was written, or None."""
    times = []
    for path in paths:
        try:
            times.append(os.stat(path).st_mtime)
        except OSError:
            pass
    return max(times) if times else None


def cluster_job_state(job_dir, now):
    """The state of one cluster job, from the files in its directory: done,
    failed (it ended without its done file), running or waiting (nothing
    written yet, e.g. still queued), with what its info.json says."""
    if os.path.exists(os.path.join(job_dir, "done")):
        state = "done"
    else:
        state = None
    summary = read_job_summary(os.path.join(job_dir, "info.json")) or {}
    if state is None:
        if (
            summary.get("status") == "done"
            and now - summary["mtime"] > FAILED_JOB_GRACE_SEC
        ):
            state = "failed"
        elif summary or os.path.exists(os.path.join(job_dir, "log")):
            state = "running"
        else:
            state = "waiting"
    return state, summary


def read_cluster_info(run_dir):
    """Status of a cluster run that has not combined its jobs (yet), put
    together from the state of the run and the files of each job."""
    cluster_dir = os.path.join(run_dir, "cluster")
    state = read_json_file(os.path.join(cluster_dir, "state.json"))
    if not isinstance(state, dict) or "stage" not in state:
        return None
    stage = state["stage"]
    now = time.time()
    # a run that combines its jobs writes info.json before its stage is done,
    # so a done run without one only made the merged gridpack
    gridpack_only = stage == "done"
    jobs = {}
    activity = [os.path.join(cluster_dir, "state.json")]
    count_unweighted = 0
    count_target = 0
    for name in CLUSTER_PASSES:
        jobs[name] = []
        if gridpack_only and name == "deploy":
            continue
        for job in state.get(f"{name}_jobs", []):
            job_dir = os.path.join(cluster_dir, name, "job_%03d" % job["index"])
            job_state, summary = cluster_job_state(job_dir, now)
            entry = {
                "index": job["index"],
                "state": job_state,
                "status": summary.get("status"),
            }
            for count in ("count_unweighted", "count_target"):
                if count in summary:
                    entry[count] = summary[count]
            # a generation job knows its share of the events from the start
            if isinstance(job.get("events"), int):
                entry["count_target"] = job["events"]
            jobs[name].append(entry)
            activity += [
                os.path.join(job_dir, "info.json"),
                os.path.join(job_dir, "log"),
            ]
            if name == "deploy":
                count_unweighted += entry.get("count_unweighted", 0)
                count_target += entry.get("count_target", 0)

    # MadGraph7 waits for all jobs of a pass and stops the run if one of them
    # did not finish: then nothing is left waiting or running
    failed = False
    if stage in CLUSTER_PASSES:
        states = [job["state"] for job in jobs[stage]]
        failed = "failed" in states and not ("running" in states or "waiting" in states)

    if gridpack_only:
        status = "done"
    elif failed:
        status = "cluster: failed"
    else:
        status = f"cluster: {stage}"
    info = {
        "status": status,
        "cluster": {
            "stage": stage,
            "jobs": jobs,
            "failed": failed,
            "gridpack_only": gridpack_only,
            "last_activity": latest_mtime(activity),
        },
    }
    if gridpack_only:
        for name in ("gridpack", "gridpack.tar.gz"):
            if os.path.exists(os.path.join(run_dir, name)):
                info["cluster"]["gridpack"] = name
    if "seed" in state:
        info["seed"] = state["seed"]
    if count_target > 0:
        info["process"] = {
            "count_unweighted": count_unweighted,
            "count_target": count_target,
        }
    return info


def read_run_info(run_dir):
    """The info.json of a run, or what a cluster run knows before it writes
    one: its jobs only add up to info.json once they are all done. None if
    there is neither."""
    info = read_json_file(os.path.join(run_dir, "info.json"))
    if isinstance(info, dict):
        return info
    return read_cluster_info(run_dir)


@api_bp.route("/processes/<process_name>/runs", methods=["GET"])
def get_runs(process_name):
    """Get list of runs for a specific process."""
    runs = []
    process_dir = os.path.join(".", process_name)
    if not os.path.isdir(process_dir):
        return {"error": "Process not found"}, 404
    events_dir = os.path.join(process_dir, "Events")
    if not os.path.isdir(events_dir):
        return {"error": "Events directory not found"}, 404
    for run_dir in os.scandir(events_dir):
        if run_dir.is_dir():
            info = read_run_info(run_dir.path) or {"status": "unknown"}
            files = [
                file_entry.name
                for file_entry in os.scandir(run_dir)
                if file_entry.is_file()
            ]
            runs.append(
                {
                    **stringify_big_ints(info),
                    "name": run_dir.name,
                    "files": files,
                }
            )
    return {"runs": sorted(runs, key=lambda run: run["name"])}, 200


@api_bp.route("/processes/<process_name>/runs/<run_name>", methods=["DELETE"])
def delete_run(process_name, run_name):
    """Delete a specific run for a process."""
    process_dir = os.path.join(".", process_name)
    if not os.path.isdir(process_dir):
        return {"error": "Process not found"}, 404
    run_dir = os.path.join(process_dir, "Events", run_name)
    if not os.path.isdir(run_dir):
        return {"error": "Run not found"}, 404
    try:
        shutil.rmtree(run_dir)
        return {"message": "Run deleted successfully"}, 200
    except Exception as e:
        return {"error": str(e)}, 500


@api_bp.route("/processes/<process_name>/runs/<run_name>/info", methods=["GET"])
def get_run_info(process_name, run_name):
    """Get details of a specific run for a process."""
    process_dir = os.path.join(".", process_name)
    if not os.path.isdir(process_dir):
        return {"error": "Process not found"}, 404
    run_dir = os.path.join(process_dir, "Events", run_name)
    if not os.path.isdir(run_dir):
        return {"error": "Run not found"}, 404
    info = read_run_info(run_dir)
    if info is None:
        if os.path.isfile(os.path.join(run_dir, "info.json")):
            # caught while it is being written: the next poll reads it
            return {"error": "info.json is being written"}, 503
        return {"status": "unknown"}, 200
    files = [
        file_entry.name for file_entry in os.scandir(run_dir) if file_entry.is_file()
    ]
    return {**stringify_big_ints(info), "files": files}, 200


@api_bp.route(
    "/processes/<process_name>/runs/<run_name>/download/<filename>", methods=["GET"]
)
def download_run_file(process_name, run_name, filename):
    """Download a specific file from a run."""
    process_dir = os.path.join(".", process_name)
    if not os.path.isdir(process_dir):
        return {"error": "Process not found"}, 404
    run_dir = os.path.join(process_dir, "Events", run_name)
    if not os.path.isdir(run_dir):
        return {"error": "Run not found"}, 404
    file_path = os.path.join(run_dir, filename)
    if not os.path.isfile(file_path):
        return {"error": "File not found"}, 404
    return send_file(os.path.abspath(file_path), as_attachment=True)


# The differential jet rates of a merged sample, which MadGraph writes after
# the Pythia8 shower as <tag>_djrs.dat in the HwU text format
DJR_SUFFIX = "_djrs.dat"

# The bands an HwU file may carry next to the central value, as the columns
# holding their lower and upper edge
HWU_BANDS = {
    "scale": ("delta_mu_min", "delta_mu_max"),
    "pdf": ("delta_pdf_min", "delta_pdf_max"),
    "merging": ("delta_merging_min", "delta_merging_max"),
}

HWU_HISTOGRAM_START = re.compile(r'^<histogram>\s+\d+\s+"([^"]*)"')
HWU_HISTOGRAM_END = re.compile(r"^<\\histogram>")


def parse_hwu(path):
    """The histograms of an HwU file: per histogram its name, the jet sample
    it belongs to (None for a histogram of the whole sample) and per bin its
    edges, central value, statistical error and the bands it carries."""
    labels = []
    histograms = []
    current = None
    with open(path, "r") as f:
        for line in f:
            line = line.strip()
            if line.startswith("##&"):
                labels = [
                    label.replace("@aux", "").strip() for label in line[3:].split("&")
                ]
                continue
            start = HWU_HISTOGRAM_START.match(line)
            if start:
                parts = [part.strip() for part in start.group(1).split("|")]
                jet_sample = None
                for part in parts[1:]:
                    if part.startswith("JETSAMPLE@"):
                        jet_sample = int(part[len("JETSAMPLE@") :])
                # -1 is how HwU marks the whole sample
                if jet_sample is not None and jet_sample < 0:
                    jet_sample = None
                current = {"name": parts[0], "jet_sample": jet_sample, "rows": []}
                continue
            if current is None:
                continue
            if HWU_HISTOGRAM_END.match(line):
                histograms.append(hwu_histogram(current, labels))
                current = None
            elif line:
                current["rows"].append([float(value) for value in line.split()])
    return histograms


def hwu_histogram(histogram, labels):
    """One parsed HwU histogram, its rows turned into columns by label."""

    def column(label, default=None):
        if label not in labels:
            return default
        index = labels.index(label)
        return [row[index] if index < len(row) else 0.0 for row in histogram["rows"]]

    rows = histogram["rows"]
    result = {
        "name": histogram["name"],
        "jet_sample": histogram["jet_sample"],
        "xmin": column("xmin", [row[0] for row in rows]),
        "xmax": column("xmax", [row[1] for row in rows]),
        "values": column("central value", [row[2] for row in rows]),
        "errors": column("dy", [row[3] if len(row) > 3 else 0.0 for row in rows]),
        "bands": {},
    }
    for band, (low, high) in HWU_BANDS.items():
        if low in labels and high in labels:
            result["bands"][band] = {"min": column(low), "max": column(high)}
    return result


@api_bp.route("/processes/<process_name>/runs/<run_name>/djrs", methods=["GET"])
def get_run_djrs(process_name, run_name):
    """The differential jet rates of a run, one entry per shower tag."""
    process_dir = os.path.join(".", process_name)
    if not os.path.isdir(process_dir):
        return {"error": "Process not found"}, 404
    run_dir = os.path.join(process_dir, "Events", run_name)
    if not os.path.isdir(run_dir):
        return {"error": "Run not found"}, 404
    djrs = []
    for entry in sorted(os.scandir(run_dir), key=lambda e: e.name):
        if not entry.is_file() or not entry.name.endswith(DJR_SUFFIX):
            continue
        try:
            histograms = parse_hwu(entry.path)
        except (OSError, ValueError, IndexError):
            continue
        if histograms:
            djrs.append(
                {
                    "tag": entry.name[: -len(DJR_SUFFIX)],
                    "file": entry.name,
                    "histograms": histograms,
                }
            )
    return {"djrs": djrs}, 200


@api_bp.route("/processes/<process_name>/scans", methods=["GET"])
def get_scans(process_name):
    """List the parameter scans of a process, read from Events/scan_*.json."""
    process_dir = os.path.join(".", process_name)
    if not os.path.isdir(process_dir):
        return {"error": "Process not found"}, 404
    events_dir = os.path.join(process_dir, "Events")
    if not os.path.isdir(events_dir):
        return {"scans": []}, 200
    scans = []
    for entry in sorted(os.scandir(events_dir), key=lambda e: e.name):
        if not entry.is_file():
            continue
        if not entry.name.startswith("scan_") or not entry.name.endswith(".json"):
            continue
        try:
            with open(entry.path, "r") as f:
                scan = json.load(f)
        except (OSError, ValueError):
            continue
        points = scan.get("points")
        if not isinstance(points, list) or not points:
            continue
        scans.append(
            {
                "name": entry.name[len("scan_") : -len(".json")],
                "file": entry.name,
                "scan_parameters": scan.get("scan_parameters", []),
                "result_keys": scan.get("result_keys", []),
                "points": points,
                "runs": [point["run_name"] for point in points if "run_name" in point],
            }
        )
    return {"scans": scans}, 200


# MadGraph7 compresses the drawings since high multiplicities have thousands
# of diagrams per subprocess; outputs made before that hold plain json
DIAGRAMS_FILES = ("diagrams.json.gz", "diagrams.json")


def find_diagrams_file(subprocess_dir):
    """Path of the diagrams of a subprocess directory, or None."""
    for name in DIAGRAMS_FILES:
        path = os.path.join(subprocess_dir, name)
        if os.path.isfile(path):
            return path
    return None


@api_bp.route("/processes/<process_name>/subprocesses", methods=["GET"])
def get_subprocesses(process_name):
    """List subprocesses that have diagrams."""
    process_dir = os.path.join(".", process_name)
    if not os.path.isdir(process_dir):
        return {"error": "Process not found"}, 404
    subprocesses_dir = os.path.join(process_dir, "SubProcesses")
    if not os.path.isdir(subprocesses_dir):
        return {"subprocesses": []}, 200
    names = []
    for entry in sorted(os.scandir(subprocesses_dir), key=lambda e: e.name):
        if entry.is_dir() and find_diagrams_file(entry.path):
            names.append(entry.name)
    return {"subprocesses": names}, 200


@api_bp.route(
    "/processes/<process_name>/subprocesses/<subproc_name>/diagrams", methods=["GET"]
)
def get_subprocess_diagrams(process_name, subproc_name):
    """Return the diagrams of a subprocess."""
    process_dir = os.path.join(".", process_name)
    if not os.path.isdir(process_dir):
        return {"error": "Process not found"}, 404
    diagrams_path = find_diagrams_file(
        os.path.join(process_dir, "SubProcesses", subproc_name)
    )
    if diagrams_path is None:
        return {"error": "diagrams.json not found"}, 404
    opener = gzip.open if diagrams_path.endswith(".gz") else open
    with opener(diagrams_path, "rt") as f:
        diagrams = json.load(f)
    return {"diagrams": diagrams}, 200
