"""`probe`: proves that Windows lets this Python load ctypes and call the Win32 API."""
import os
import sys

import sc2mem


def add_arguments(parser):
    pass


def run(args, emit):
    if sc2mem.Win32().current_pid() != os.getpid():
        raise sc2mem.HelperError(sc2mem.EXIT_WIN32, "ctypes returned an unexpected process ID")
    return {"probe": True, "python": "%d.%d.%d" % sys.version_info[:3]}
