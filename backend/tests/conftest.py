import os
import sys
import tempfile
from pathlib import Path

# Isolated data dir + sqlite DB for the whole test session (must happen before app imports).
_tmp = tempfile.mkdtemp(prefix="vc-test-")
os.environ["VC_DATA_DIR"] = _tmp
os.environ["VC_DATABASE_URL"] = ""
os.environ["VC_WORKER"] = "local"
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
