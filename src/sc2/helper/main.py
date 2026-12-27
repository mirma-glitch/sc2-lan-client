"""DirectLock memory helper. Run by the bundled, PSF-signed portable Python only.

    python.exe -I -S -B main.py <subcommand> [options]

stdout is JSON lines: any number of {"type":"event",...}, then exactly one
{"type":"result","ok":bool,...}. The exit code is 0 on success, otherwise the
result's "code" (see sc2mem.HelperError).

To add a subcommand: write a module with add_arguments(parser) and
run(args, emit) -> dict, then add it to COMMANDS. For anything that touches SC2,
get access through sc2mem.open_sc2(), which enforces the pinned SHA-256.
"""
import importlib
import json
import os
import sys

# The embeddable package's ._pth file keeps the script folder off sys.path.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import argparse  # noqa: E402

from sc2mem import EXIT_INTERNAL, EXIT_REFUSED, HelperError  # noqa: E402

COMMANDS = {
    "probe": "probe",
    "guest-unlock": "guest_unlock",
    "turn-interval": "turn_interval",
    "observer-gate": "observer_gate",
    "observer-attach": "observer_attach",
    "resume-match": "resume_match",
    "resume-view": "resume_view",
    "waiting-window": "waiting_window",
}


class JsonArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        raise HelperError(EXIT_REFUSED, "Invalid arguments: " + message)


def write_line(kind, fields):
    sys.stdout.write(json.dumps({"type": kind, **fields}, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def emit_event(name, **fields):
    write_line("event", {"event": name, **fields})


def main(argv):
    try:
        if not argv or argv[0] not in COMMANDS:
            raise HelperError(EXIT_REFUSED, "Usage: main.py <%s> [options]" % "|".join(COMMANDS))
        command = importlib.import_module(COMMANDS[argv[0]])
        parser = JsonArgumentParser(prog=argv[0], add_help=False, allow_abbrev=False)
        command.add_arguments(parser)
        result = command.run(parser.parse_args(argv[1:]), emit_event)
    except HelperError as err:
        write_line("result", {"ok": False, "code": err.code, "error": str(err), **err.fields})
        return err.code
    except Exception as err:  # the caller always gets a JSON result
        write_line("result", {
            "ok": False, "code": EXIT_INTERNAL,
            "error": "Internal helper error: %s: %s" % (type(err).__name__, err),
        })
        return EXIT_INTERNAL
    write_line("result", {"ok": True, **result})
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
