"""Puts backend/ml-training/payments on sys.path (the directory name has a hyphen, so it is not a package)."""
import os
import sys

sys.path.insert(0, os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')))
