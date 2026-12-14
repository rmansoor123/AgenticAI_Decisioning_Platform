"""Puts backend/ml-training/ato on sys.path (the directory name has a hyphen, so it is not a package)."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
