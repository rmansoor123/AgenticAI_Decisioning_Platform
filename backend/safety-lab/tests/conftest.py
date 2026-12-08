import os
import sys

os.environ.setdefault("HF_HUB_OFFLINE", "1")          # unit tests never download weights
os.environ.setdefault("TRANSFORMERS_VERBOSITY", "error")
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
