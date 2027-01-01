# Vercel serverless entry: serves the FastAPI app for every /api/* request (see vercel.json rewrites).
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "backend"))
from main import app  # noqa: E402,F401
