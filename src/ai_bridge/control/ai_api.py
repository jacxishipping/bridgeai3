"""AI API & Agent Integration Layer for AI Bridge Control Plane.

Provides:
1. Tool catalog: schemas formatted for OpenAI, Anthropic Claude, Gemini, and raw JSON Schema.
2. Synchronous tool execution: /api/ai/execute (targets Windows GUI, Linux shell, or droplet).
3. Autonomous ReAct agent: /api/ai/agent (Bring-Your-Own-Key for OpenAI, Claude, Gemini, Groq, Ollama).
4. OpenAI-compatible chat completions proxy: /v1/chat/completions (for LangChain, CrewAI, AutoGen, Cursor).
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import time
import urllib.error
import urllib.request
import uuid
from typing import Any, Callable

from fastapi import Header, HTTPException, Request, Response
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

from ..policy import TOOL_TIERS, RiskTier, normalize_tool_name
from . import db as dbmod
from . import task_service as task_service_mod
from .dispatch import dispatch
from .mcp_client import execute_mcp_tool, format_mcp_tool_for_llm
from .mcp_oauth import enforce_mcp_tool_policy, ensure_valid_mcp_token

# Set of tools specifically for desktop GUI automation
DESKTOP_TOOLS = {
    "get_desktop_status",
    "capture_desktop_screenshot",
    "take_screenshot",
    "launch_approved_application",
    "perform_approved_ui_action",
    "mouse_click",
    "mouse_move",
    "mouse_scroll",
    "mouse_drag",
    "keyboard_type",
    "keyboard_press",
    "list_desktop_windows",
    "get_active_window",
    "focus_window",
    "maximize_window",
    "minimize_window",
    "restore_window",
    "close_window",
    "move_resize_window",
    "invoke_element",
    "set_element_value",
    "focus_element",
    "get_screen_size",
    "ocr_screen",
    "click_text",
    "click_element",
    "list_ui_elements",
    "set_of_marks_screenshot",
    "wait_for_text",
    "verify_screen_contains",
    "press_hotkey",
    "execute_workflow",
    "desktop_get_monitors",
    "desktop_get_windows",
    "desktop_get_ui_elements",
    "desktop_get_screenshot",
    "desktop_get_window_screenshot",
    "desktop_mouse_move",
    "desktop_click",
    "desktop_keyboard",
    "desktop_scroll",
    "desktop_open_application",
    "desktop_wait",
    "desktop_verify_action",
    "capture_desktop_frame",
}

# Master tool catalog with descriptions and JSON schema properties
TOOL_CATALOG: dict[str, dict[str, Any]] = {
    "run_shell": {
        "description": "Execute a shell command (bash/sh on Linux, PowerShell/cmd on Windows) on the target device or local host.",
        "category": "shell",
        "parameters": {
            "type": "object",
            "properties": {
                "command": {"type": "string", "description": "The command line string to execute."},
                "device": {"type": "string", "description": "Target device name or ID (e.g. 'ubuntu', 'windows-pc', or 'local')."},
                "working_directory": {"type": "string", "description": "Optional working directory.", "default": ""},
                "timeout": {"type": "integer", "description": "Execution timeout in seconds.", "default": 60},
            },
            "required": ["command"],
        },
    },
    "run_powershell": {
        "description": "Execute a PowerShell command anywhere on the target Windows PC (requires Full PC Access).",
        "category": "shell",
        "parameters": {
            "type": "object",
            "properties": {
                "command": {"type": "string", "description": "PowerShell script or command to run."},
                "working_directory": {"type": "string", "description": "Optional working directory path."},
                "timeout": {"type": "integer", "description": "Timeout in seconds.", "default": 60},
                "device": {"type": "string", "description": "Target Windows device."},
            },
            "required": ["command"],
        },
    },
    "list_drives": {
        "description": "List all local drives, volume labels, and free/total storage on the Windows PC (requires Full PC Access).",
        "category": "files",
        "parameters": {
            "type": "object",
            "properties": {
                "device": {"type": "string", "description": "Target Windows device."},
            },
        },
    },
    "list_directory": {
        "description": "List files and folders at any path on the Windows PC when Full PC Access is allowed.",
        "category": "files",
        "parameters": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Absolute or environment path (e.g. C:\\\\Users, %USERPROFILE%\\\\Desktop)."},
                "device": {"type": "string", "description": "Target Windows device."},
            },
        },
    },
    "read_pc_file": {
        "description": "Read any accessible text file anywhere on the Windows PC (requires Full PC Access).",
        "category": "files",
        "parameters": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Full file path on the PC."},
                "device": {"type": "string", "description": "Target Windows device."},
            },
            "required": ["path"],
        },
    },
    "write_pc_file": {
        "description": "Write or update any file anywhere on the Windows PC (requires Full PC Access).",
        "category": "files",
        "parameters": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Full file path on the PC."},
                "content": {"type": "string", "description": "Text content to write."},
                "device": {"type": "string", "description": "Target Windows device."},
            },
            "required": ["path", "content"],
        },
    },
    "kill_process": {
        "description": "Terminate a running process on the Windows PC by PID or process name (requires Full PC Access).",
        "category": "system",
        "parameters": {
            "type": "object",
            "properties": {
                "pid": {"type": "integer", "description": "Process ID to terminate."},
                "name": {"type": "string", "description": "Process name (e.g. 'notepad')."},
                "device": {"type": "string", "description": "Target Windows device."},
            },
        },
    },
    "take_screenshot": {
        "description": "Capture the primary desktop display on a Windows workstation or GUI device. The screenshot is attached to the conversation as an image "
        "so you can inspect it; coordinates you read from it are native screen pixels.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "device": {"type": "string", "description": "Target Windows device name or ID (defaults to active Windows workstation)."},
                "quality": {"type": "integer", "description": "JPEG compression quality (1-100).", "default": 75},
            },
        },
    },
    "mouse_click": {
        "description": "Click the mouse at (x, y) on the target Windows machine. Use coordinates read from the latest take_screenshot image; they are native screen pixels.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "x": {"type": "integer", "description": "X coordinate in pixels."},
                "y": {"type": "integer", "description": "Y coordinate in pixels."},
                "button": {"type": "string", "enum": ["left", "right", "middle"], "description": "Mouse button.", "default": "left"},
                "clicks": {"type": "integer", "description": "Number of clicks (1 for single click, 2 for double click).", "default": 1},
                "device": {"type": "string", "description": "Target device (defaults to active Windows workstation)."},
            },
            "required": ["x", "y"],
        },
    },
    "mouse_move": {
        "description": "Move the mouse cursor smoothly to coordinates (x, y) on the target Windows machine.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "x": {"type": "integer", "description": "Target X coordinate."},
                "y": {"type": "integer", "description": "Target Y coordinate."},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["x", "y"],
        },
    },
    "mouse_scroll": {
        "description": "Scroll the mouse wheel vertically or horizontally at optional (x, y) location.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "delta": {"type": "integer", "description": "Scroll delta (negative scrolls down, positive scrolls up).", "default": -120},
                "x": {"type": "integer", "description": "Optional X coordinate before scrolling."},
                "y": {"type": "integer", "description": "Optional Y coordinate before scrolling."},
                "device": {"type": "string", "description": "Target device."},
            },
        },
    },
    "mouse_drag": {
        "description": "Drag the mouse from (start_x, start_y) to (end_x, end_y) with left button held down.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "start_x": {"type": "integer", "description": "Initial X coordinate."},
                "start_y": {"type": "integer", "description": "Initial Y coordinate."},
                "end_x": {"type": "integer", "description": "Ending X coordinate."},
                "end_y": {"type": "integer", "description": "Ending Y coordinate."},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["start_x", "start_y", "end_x", "end_y"],
        },
    },
    "keyboard_type": {
        "description": "Type a string of text keystrokes into the currently focused window on the target Windows machine.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "text": {"type": "string", "description": "The exact text characters to type."},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["text"],
        },
    },
    "keyboard_press": {
        "description": "Press a special key or hotkey combination (e.g. 'enter', 'tab', 'escape', 'ctrl+c', 'win+r') on the target Windows machine.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "key": {"type": "string", "description": "Key name (e.g. enter, esc, tab, backspace, win, ctrl+c, alt+f4)."},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["key"],
        },
    },
    "click_text": {
        "description": "Find and click any visible text, button, or label on the desktop screen using native OCR + UI grounding (no pixel guessing needed).",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "text": {"type": "string", "description": "Text or label on screen to locate and click."},
                "occurrence": {"type": "integer", "description": "Which occurrence to click if text appears multiple times (default 1).", "default": 1},
                "button": {"type": "string", "description": "Mouse button: 'left', 'right', 'middle'.", "default": "left"},
                "clicks": {"type": "integer", "description": "Number of clicks: 1 for single click, 2 for double click.", "default": 1},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["text"],
        },
    },
    "click_element": {
        "description": "Click a labeled mark (from set_of_marks_screenshot) or UI element name on screen.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "mark_id": {"type": "string", "description": "Numbered mark tag (e.g. '1', '2') from set_of_marks_screenshot."},
                "name": {"type": "string", "description": "Name or text of the control to click."},
                "button": {"type": "string", "description": "Mouse button: 'left' or 'right'.", "default": "left"},
                "clicks": {"type": "integer", "description": "Click count: 1 (single) or 2 (double).", "default": 1},
                "device": {"type": "string", "description": "Target device."},
            },
        },
    },
    "ocr_screen": {
        "description": "Run native OCR on the current desktop screen and return recognized text lines, words, and exact bounding boxes.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "device": {"type": "string", "description": "Target device."},
            },
        },
    },
    "set_of_marks_screenshot": {
        "description": "Capture a desktop screenshot with numbered visual tag badges ([1], [2], [3]) overlaid over interactive elements, returning the annotated image and element index.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "max_marks": {"type": "integer", "description": "Maximum elements to tag (default 40).", "default": 40},
                "device": {"type": "string", "description": "Target device."},
            },
        },
    },
    "list_ui_elements": {
        "description": "List visible interactive Windows controls (menus, buttons, input fields, child controls) with labels and coordinates.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "device": {"type": "string", "description": "Target device."},
            },
        },
    },
    "wait_for_text": {
        "description": "Poll the desktop screen using native OCR until the expected text appears (e.g. waiting for page to load or window to open), or timeout.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "text": {"type": "string", "description": "Text or label to wait for on screen."},
                "timeout_seconds": {"type": "number", "description": "Maximum seconds to wait (default 15).", "default": 15.0},
                "poll_interval": {"type": "number", "description": "Seconds between OCR polls (default 1.0).", "default": 1.0},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["text"],
        },
    },
    "verify_screen_contains": {
        "description": "Instant one-shot assertion to verify whether specific text or button is visible on the desktop screen.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "text": {"type": "string", "description": "Text or label to verify on screen."},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["text"],
        },
    },
    "press_hotkey": {
        "description": "Press a keyboard shortcut combo on the desktop (e.g. 'ctrl+s', 'ctrl+c', 'ctrl+v', 'alt+tab', 'enter', 'esc').",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "combo": {"type": "string", "description": "Hotkey combo, e.g. 'ctrl+s', 'alt+f4', 'enter'."},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["combo"],
        },
    },
    "execute_workflow": {
        "description": "Execute a multi-step autonomous plan of actions sequentially with step verification and self-correcting retry.",
        "category": "workflow",
        "parameters": {
            "type": "object",
            "properties": {
                "steps": {
                    "type": "array",
                    "description": "Ordered list of step action dicts: [{'action': '...', 'args': {...}, 'name': '...'}].",
                    "items": {"type": "object"},
                },
                "stop_on_failure": {"type": "boolean", "description": "Halt subsequent steps if a step fails.", "default": True},
                "max_retries": {"type": "integer", "description": "Retries per step if an action fails.", "default": 1},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["steps"],
        },
    },
    "broadcast_fleet_command": {
        "description": "Broadcast an action or diagnostic tool across multiple fleet devices simultaneously.",
        "category": "fleet",
        "parameters": {
            "type": "object",
            "properties": {
                "tool": {"type": "string", "description": "The tool to broadcast across nodes (e.g. 'run_shell', 'get_system_info')."},
                "args": {"type": "object", "description": "Arguments for the tool (e.g. {'command': 'uptime'}).", "default": {}},
                "target_os": {"type": "string", "description": "Optional OS filter ('linux', 'windows', or omit for all)."},
                "target_device_ids": {"type": "array", "items": {"type": "string"}, "description": "Explicit list of device IDs."},
            },
            "required": ["tool"],
        },
    },
    "list_desktop_windows": {
        "description": "List all currently open desktop application windows, titles, and handle IDs on the target machine.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "device": {"type": "string", "description": "Target device."},
            },
        },
    },
    "focus_window": {
        "description": "Bring an open application window to the foreground by matching its title substring.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Window title substring (case-insensitive)."},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["title"],
        },
    },
    "get_active_window": {
        "description": "Get details (handle, title, process, bounds) of the currently active foreground window.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "device": {"type": "string", "description": "Target device."},
            },
        },
    },
    "maximize_window": {
        "description": "Maximize an open application window by title substring or handle.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Window title substring."},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["title"],
        },
    },
    "minimize_window": {
        "description": "Minimize an open application window by title substring or handle.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Window title substring."},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["title"],
        },
    },
    "restore_window": {
        "description": "Restore a minimized or maximized window to normal state.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Window title substring."},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["title"],
        },
    },
    "close_window": {
        "description": "Send WM_CLOSE to close a window cleanly by title substring or handle.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Window title substring."},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["title"],
        },
    },
    "move_resize_window": {
        "description": "Move and/or resize a desktop window cleanly via SetWindowPos.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Window title substring."},
                "x": {"type": "integer", "description": "Optional target X position."},
                "y": {"type": "integer", "description": "Optional target Y position."},
                "width": {"type": "integer", "description": "Optional target width."},
                "height": {"type": "integer", "description": "Optional target height."},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["title"],
        },
    },
    "invoke_element": {
        "description": "Invoke, toggle, select, or expand a native Windows UI Automation control by name/automation_id.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "Control name or AutomationId."},
                "window": {"type": "string", "description": "Optional target window title."},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["name"],
        },
    },
    "set_element_value": {
        "description": "Set text or input value directly on a native Windows UI Automation control by name/automation_id.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "Input field name or AutomationId."},
                "value": {"type": "string", "description": "Text/value to enter."},
                "submit": {"type": "boolean", "description": "Press Enter after setting value.", "default": False},
                "window": {"type": "string", "description": "Optional target window title."},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["name", "value"],
        },
    },
    "focus_element": {
        "description": "Set keyboard focus onto a specific Windows UI element.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "Element name or AutomationId."},
                "window": {"type": "string", "description": "Optional target window title."},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["name"],
        },
    },
    "get_screen_size": {
        "description": "Get the primary monitor screen resolution (width and height in pixels) of the target machine.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "device": {"type": "string", "description": "Target device."},
            },
        },
    },
    "launch_approved_application": {
        "description": "Launch an approved application by name or executable path on the target machine.",
        "category": "desktop",
        "parameters": {
            "type": "object",
            "properties": {
                "app_name": {"type": "string", "description": "Application name or binary name (e.g. 'notepad', 'chrome', 'code')."},
                "url": {"type": "string", "description": "Optional URL or file argument to pass."},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["app_name"],
        },
    },
    "read_file": {
        "description": "Read text content from any file path on the target machine (or workspace).",
        "category": "files",
        "parameters": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Absolute or workspace-relative path to the file."},
                "max_chars": {"type": "integer", "description": "Maximum characters to return.", "default": 100000},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["path"],
        },
    },
    "write_file": {
        "description": "Write or overwrite text content to a file on the target machine.",
        "category": "files",
        "parameters": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Destination file path."},
                "content": {"type": "string", "description": "Text content to write."},
                "overwrite": {"type": "boolean", "description": "Allow overwriting if file already exists.", "default": False},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["path", "content"],
        },
    },
    "list_workspace": {
        "description": "List files and subdirectories within a directory path on the target device.",
        "category": "files",
        "parameters": {
            "type": "object",
            "properties": {
                "relative_directory": {"type": "string", "description": "Directory path (defaults to workspace root).", "default": "."},
                "device": {"type": "string", "description": "Target device."},
            },
        },
    },
    "list_devices": {
        "description": "List all enrolled fleet devices (Windows workstations, Linux servers, WSL) and the local host with online status and system info.",
        "category": "system",
        "parameters": {
            "type": "object",
            "properties": {},
        },
    },
    "get_device_status": {
        "description": "Get detailed heartbeat, OS, policy, and tool availability status for a specific device.",
        "category": "system",
        "parameters": {
            "type": "object",
            "properties": {
                "device_id": {"type": "string", "description": "Device ID or friendly name.", "default": "local"},
            },
        },
    },
    "get_system_info": {
        "description": "Get operating system details, machine architecture, Python version, and workspace paths.",
        "category": "system",
        "parameters": {
            "type": "object",
            "properties": {
                "device": {"type": "string", "description": "Target device."},
            },
        },
    },
    "get_resource_usage": {
        "description": "Get real-time CPU percentage, RAM memory usage, and uptime from the target device.",
        "category": "system",
        "parameters": {
            "type": "object",
            "properties": {
                "device": {"type": "string", "description": "Target device."},
            },
        },
    },
    "get_disk_usage": {
        "description": "Get total, used, and free disk space on the primary filesystem.",
        "category": "system",
        "parameters": {
            "type": "object",
            "properties": {
                "device": {"type": "string", "description": "Target device."},
            },
        },
    },
    "get_memory_usage": {
        "description": "Get detailed physical and virtual RAM memory statistics.",
        "category": "system",
        "parameters": {
            "type": "object",
            "properties": {
                "device": {"type": "string", "description": "Target device."},
            },
        },
    },
    "get_network_info": {
        "description": "Get network interface configurations, MAC addresses, and active IP addresses.",
        "category": "system",
        "parameters": {
            "type": "object",
            "properties": {
                "device": {"type": "string", "description": "Target device."},
            },
        },
    },
    "list_processes": {
        "description": "List top running system processes sorted by CPU and memory usage.",
        "category": "system",
        "parameters": {
            "type": "object",
            "properties": {
                "limit": {"type": "integer", "description": "Maximum processes to return.", "default": 50},
                "device": {"type": "string", "description": "Target device."},
            },
        },
    },
    "get_service_status": {
        "description": "Check if a background system service (e.g. nginx, ssh, docker, postgresql) is running.",
        "category": "system",
        "parameters": {
            "type": "object",
            "properties": {
                "service": {"type": "string", "description": "Service name."},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["service"],
        },
    },
    "list_docker_containers": {
        "description": "List active Docker containers, images, status, and exposed ports on the target machine.",
        "category": "system",
        "parameters": {
            "type": "object",
            "properties": {
                "device": {"type": "string", "description": "Target device."},
            },
        },
    },
    "install_package": {
        "description": "Install or update a software package using the system package manager (apt, pip, npm, winget, choco).",
        "category": "package",
        "parameters": {
            "type": "object",
            "properties": {
                "package_id": {"type": "string", "description": "Package name to install."},
                "version": {"type": "string", "description": "Optional package version."},
                "device": {"type": "string", "description": "Target device."},
            },
            "required": ["package_id"],
        },
    },
    "git_status": {
        "description": "Get git repository status (staged, modified, untracked files) in the target directory.",
        "category": "git",
        "parameters": {
            "type": "object",
            "properties": {
                "relative_directory": {"type": "string", "description": "Path to git repository directory.", "default": "."},
                "device": {"type": "string", "description": "Target device."},
            },
        },
    },
    "git_diff": {
        "description": "Get git diff output showing pending unstaged and staged code modifications.",
        "category": "git",
        "parameters": {
            "type": "object",
            "properties": {
                "relative_directory": {"type": "string", "description": "Path to git repository directory.", "default": "."},
                "device": {"type": "string", "description": "Target device."},
            },
        },
    },
    "run_project_tests": {
        "description": "Run the project test suite (e.g. pytest, npm test, cargo test) and return test output.",
        "category": "diagnostic",
        "parameters": {
            "type": "object",
            "properties": {
                "test_command": {"type": "string", "description": "Test command (e.g. 'pytest', 'npm test').", "default": "pytest"},
                "timeout": {"type": "integer", "description": "Execution timeout in seconds.", "default": 120},
                "device": {"type": "string", "description": "Target device."},
            },
        },
    },
}

# Add aliases and additional mapped tools
from ..connectors import (  # noqa: E402
    browserbase as _browserbase,
)
from ..connectors import (  # noqa: E402
    firecrawl as _firecrawl,
)
from ..connectors import (  # noqa: E402
    microsoft365 as _m365,
)
from ..connectors import (  # noqa: E402
    you_search as _you_search,
)

TOOL_CATALOG.update(_m365.TOOL_SPECS)
TOOL_CATALOG.update(_browserbase.TOOL_SPECS)
TOOL_CATALOG.update(_firecrawl.TOOL_SPECS)
TOOL_CATALOG.update(_you_search.TOOL_SPECS)

TOOL_CATALOG["capture_desktop_screenshot"] = {
    **TOOL_CATALOG["take_screenshot"],
    "description": "Alias for take_screenshot: captures desktop display on target device.",
}

# These names have historical schemas but no handler in the local dispatcher.
# Keeping them in the public/agent catalogue causes tool calls that can only
# fail at execution time; restore an entry only with a tested dispatcher path.
_UNIMPLEMENTED_LOCAL_TOOLS = frozenset(
    {
        "close_window",
        "focus_element",
        "get_active_window",
        "invoke_element",
        "kill_process",
        "list_directory",
        "list_drives",
        "maximize_window",
        "minimize_window",
        "move_resize_window",
        "read_pc_file",
        "restore_window",
        "run_powershell",
        "set_element_value",
        "write_pc_file",
    }
)
for _tool_name in _UNIMPLEMENTED_LOCAL_TOOLS:
    TOOL_CATALOG.pop(_tool_name, None)


def _obj_schema(props: dict[str, Any], required: list[str] | None = None) -> dict[str, Any]:
    out: dict[str, Any] = {"type": "object", "properties": props}
    if required:
        out["required"] = required
    return out


_ADDITIONAL_TOOL_SPECS: dict[str, dict[str, Any]] = {
    # Workspace, dev, git, diagnostics
    "read_workspace_file": {
        "description": "Read text contents of a confined workspace file.",
        "category": "filesystem",
        "parameters": _obj_schema({"relative_path": {"type": "string"}, "device": {"type": "string"}}, ["relative_path"]),
    },
    "search_workspace": {
        "description": "Search workspace files for a text query.",
        "category": "filesystem",
        "parameters": _obj_schema({"query": {"type": "string"}, "relative_directory": {"type": "string", "default": "."}, "device": {"type": "string"}}, ["query"]),
    },
    "create_workspace_file": {
        "description": "Create or overwrite a confined workspace file.",
        "category": "filesystem",
        "parameters": _obj_schema(
            {"relative_path": {"type": "string"}, "content": {"type": "string"}, "overwrite": {"type": "boolean", "default": False}, "device": {"type": "string"}}, ["relative_path", "content"]
        ),
    },
    "edit_workspace_file": {
        "description": "Replace exact text inside a workspace file.",
        "category": "filesystem",
        "parameters": _obj_schema(
            {"relative_path": {"type": "string"}, "old_text": {"type": "string"}, "new_text": {"type": "string"}, "device": {"type": "string"}}, ["relative_path", "old_text", "new_text"]
        ),
    },
    "move_workspace_file": {
        "description": "Move or rename a confined workspace file.",
        "category": "filesystem",
        "parameters": _obj_schema({"source": {"type": "string"}, "destination": {"type": "string"}, "device": {"type": "string"}}, ["source", "destination"]),
    },
    "delete_workspace_file": {
        "description": "Delete a confined workspace file (Tier 4 approval required).",
        "category": "filesystem",
        "parameters": _obj_schema({"relative_path": {"type": "string"}, "device": {"type": "string"}}, ["relative_path"]),
    },
    "workspace_project_structure": {
        "description": "Return a bounded tree view of project directories and files.",
        "category": "filesystem",
        "parameters": _obj_schema({"relative_directory": {"type": "string", "default": "."}, "max_depth": {"type": "integer", "default": 3}, "device": {"type": "string"}}),
    },
    "dev_workspace_plan": {
        "description": "Inspect project type, toolchain, and structure for engineering planning.",
        "category": "diagnostic",
        "parameters": _obj_schema({"relative_directory": {"type": "string", "default": "."}, "max_depth": {"type": "integer", "default": 3}, "device": {"type": "string"}}),
    },
    "run_linter": {
        "description": "Run the configured project linter (ruff check).",
        "category": "diagnostic",
        "parameters": _obj_schema({"timeout": {"type": "integer", "default": 60}, "device": {"type": "string"}}),
    },
    "run_project_tests_structured": {
        "description": "Run allowlisted project tests and return structured pass/fail counts.",
        "category": "diagnostic",
        "parameters": _obj_schema({"test_command": {"type": "string", "default": "pytest -q"}, "timeout": {"type": "integer", "default": 120}, "device": {"type": "string"}}),
    },
    "create_backup": {
        "description": "Create a confined zip backup archive of a workspace directory.",
        "category": "filesystem",
        "parameters": _obj_schema({"relative_directory": {"type": "string", "default": "."}, "device": {"type": "string"}}),
    },
    "deploy_application": {
        "description": "Stage project artifacts into a confined deployment directory.",
        "category": "system",
        "parameters": _obj_schema({"project_directory": {"type": "string", "default": "."}, "target_directory": {"type": "string", "default": "deploy-staging"}, "device": {"type": "string"}}),
    },
    "git_create_branch": {
        "description": "Create and check out a new Git branch inside the workspace.",
        "category": "git",
        "parameters": _obj_schema({"branch_name": {"type": "string"}, "relative_directory": {"type": "string", "default": "."}, "device": {"type": "string"}}, ["branch_name"]),
    },
    "git_checkpoint": {
        "description": "Stage workspace changes and create a Git checkpoint commit.",
        "category": "git",
        "parameters": _obj_schema({"relative_directory": {"type": "string", "default": "."}, "message": {"type": "string", "default": "ai-bridge checkpoint"}, "device": {"type": "string"}}),
    },
    "git_apply_patch": {
        "description": "Validate or apply a unified diff patch inside the workspace.",
        "category": "git",
        "parameters": _obj_schema(
            {"patch_text": {"type": "string"}, "relative_directory": {"type": "string", "default": "."}, "check_only": {"type": "boolean", "default": False}, "device": {"type": "string"}},
            ["patch_text"],
        ),
    },
    "git_log": {
        "description": "Return concise recent Git commit history for a workspace repository.",
        "category": "git",
        "parameters": _obj_schema({"relative_directory": {"type": "string", "default": "."}, "limit": {"type": "integer", "default": 20}, "device": {"type": "string"}}),
    },
    "git_commit": {
        "description": "Commit currently staged changes inside the workspace repository.",
        "category": "git",
        "parameters": _obj_schema({"message": {"type": "string"}, "relative_directory": {"type": "string", "default": "."}, "device": {"type": "string"}}, ["message"]),
    },
    "get_recent_logs": {
        "description": "Read recent system, application, or security logs from the target device.",
        "category": "diagnostic",
        "parameters": _obj_schema({"source": {"type": "string", "default": "system"}, "lines": {"type": "integer", "default": 50}, "device": {"type": "string"}}),
    },
    "run_diagnostic_task": {
        "description": "Run a read-only diagnostic task (uptime, disk_usage, memory_summary).",
        "category": "diagnostic",
        "parameters": _obj_schema({"task_name": {"type": "string"}, "device": {"type": "string"}}, ["task_name"]),
    },
    # Desktop & native streaming
    "capture_desktop_frame": {
        "description": "Capture a scaled JPEG desktop frame for iterative GUI navigation.",
        "category": "desktop",
        "parameters": _obj_schema({"scale": {"type": "number", "default": 0.75}, "quality": {"type": "integer", "default": 70}, "device": {"type": "string"}}),
    },
    "get_native_encode_status": {
        "description": "Inspect hardware/native H.264 encoder availability and timing settings.",
        "category": "desktop",
        "parameters": _obj_schema({"device": {"type": "string"}}),
    },
    "desktop_get_screenshot": {**TOOL_CATALOG["take_screenshot"], "description": "Canonical computer-use screenshot capture."},
    "desktop_get_window_screenshot": {
        "description": "Capture a specific desktop window by HWND or title substring.",
        "category": "desktop",
        "parameters": _obj_schema({"hwnd": {"type": "integer"}, "title": {"type": "string"}, "scale": {"type": "number", "default": 1.0}, "device": {"type": "string"}}),
    },
    "desktop_get_status": {
        "description": "Inspect desktop GUI automation capability, backend library, and screen geometry.",
        "category": "desktop",
        "parameters": _obj_schema({"device": {"type": "string"}}),
    },
    "desktop_get_monitors": {
        "description": "List physical displays and bounding rectangles on the target workstation.",
        "category": "desktop",
        "parameters": _obj_schema({"device": {"type": "string"}}),
    },
    "desktop_clipboard_get": {"description": "Read current text from the target desktop clipboard.", "category": "desktop", "parameters": _obj_schema({"device": {"type": "string"}})},
    "desktop_clipboard_set": {
        "description": "Write text to the target desktop clipboard and optionally paste it.",
        "category": "desktop",
        "parameters": _obj_schema({"text": {"type": "string"}, "paste": {"type": "boolean", "default": False}, "device": {"type": "string"}}, ["text"]),
    },
    "desktop_mouse_move": {
        "description": "Move the desktop cursor to (x, y) in native pixels.",
        "category": "desktop",
        "parameters": _obj_schema({"x": {"type": "integer"}, "y": {"type": "integer"}, "device": {"type": "string"}}, ["x", "y"]),
    },
    "desktop_click": {
        "description": "Click the desktop mouse button at (x, y).",
        "category": "desktop",
        "parameters": _obj_schema(
            {"x": {"type": "integer"}, "y": {"type": "integer"}, "button": {"type": "string", "default": "left"}, "clicks": {"type": "integer", "default": 1}, "device": {"type": "string"}}, ["x", "y"]
        ),
    },
    "desktop_keyboard": {
        "description": "Type text or press/hold a named desktop key.",
        "category": "desktop",
        "parameters": _obj_schema({"text": {"type": "string"}, "key": {"type": "string"}, "action": {"type": "string", "default": "type"}, "device": {"type": "string"}}),
    },
    "desktop_scroll": {
        "description": "Scroll the mouse wheel vertically at an optional desktop position.",
        "category": "desktop",
        "parameters": _obj_schema({"delta": {"type": "integer", "default": -120}, "x": {"type": "integer"}, "y": {"type": "integer"}, "device": {"type": "string"}}),
    },
    "desktop_execute_command": {
        "description": "Execute a confined command on the desktop workstation.",
        "category": "desktop",
        "parameters": _obj_schema(
            {"command": {"type": "string"}, "working_directory": {"type": "string", "default": ""}, "timeout": {"type": "integer", "default": 60}, "device": {"type": "string"}}, ["command"]
        ),
    },
    "desktop_open_application": {
        "description": "Open an allowlisted desktop application or URL.",
        "category": "desktop",
        "parameters": _obj_schema({"app_name": {"type": "string"}, "url": {"type": "string"}, "device": {"type": "string"}}, ["app_name"]),
    },
    "desktop_get_windows": {"description": "List visible desktop windows and titles.", "category": "desktop", "parameters": _obj_schema({"device": {"type": "string"}})},
    "desktop_wait": {
        "description": "Wait for a delay, visible OCR text, or an active window title.",
        "category": "desktop",
        "parameters": _obj_schema(
            {
                "condition": {"type": "string", "default": "sleep"},
                "text": {"type": "string"},
                "window_title": {"type": "string"},
                "seconds": {"type": "number", "default": 1.0},
                "timeout_seconds": {"type": "number", "default": 10.0},
                "device": {"type": "string"},
            }
        ),
    },
    "desktop_verify_action": {
        "description": "Verify desktop state after input using window title, OCR text, and optional screenshot.",
        "category": "desktop",
        "parameters": _obj_schema(
            {
                "expected_text": {"type": "string"},
                "expected_window": {"type": "string"},
                "wait_seconds": {"type": "number", "default": 0.35},
                "capture_after": {"type": "boolean", "default": True},
                "device": {"type": "string"},
            }
        ),
    },
    "desktop_get_ui_elements": {
        "description": "Enumerate accessible UI automation elements on the desktop.",
        "category": "desktop",
        "parameters": _obj_schema(
            {"include_controls": {"type": "boolean", "default": True}, "max_elements": {"type": "integer", "default": 25}, "monitor_index": {"type": "integer"}, "device": {"type": "string"}}
        ),
    },
    "desktop_veto_action": {
        "description": "Cancel or veto a pending anticipatory desktop action by intent_id.",
        "category": "desktop",
        "parameters": _obj_schema({"intent_id": {"type": "string"}, "reason": {"type": "string", "default": "Operator override"}}, ["intent_id"]),
    },
    "desktop_anticipate_action": {
        "description": "Emit a countdown anticipatory overlay for an upcoming desktop GUI action.",
        "category": "desktop",
        "parameters": _obj_schema(
            {"action": {"type": "string"}, "x": {"type": "number"}, "y": {"type": "number"}, "label": {"type": "string"}, "countdown_ms": {"type": "integer", "default": 2000}}, ["action", "x", "y"]
        ),
    },
    "get_clipboard": {"description": "Read current desktop clipboard text.", "category": "desktop", "parameters": _obj_schema({"device": {"type": "string"}})},
    "set_clipboard": {
        "description": "Set desktop clipboard text and optionally trigger paste.",
        "category": "desktop",
        "parameters": _obj_schema({"text": {"type": "string"}, "paste": {"type": "boolean", "default": False}, "device": {"type": "string"}}, ["text"]),
    },
    "perform_approved_ui_action": {
        "description": "Run a named GUI input action (click, scroll, type_text, press_key, drag, list_windows, etc.).",
        "category": "desktop",
        "parameters": _obj_schema(
            {
                "action": {"type": "string"},
                "x": {"type": "integer"},
                "y": {"type": "integer"},
                "text": {"type": "string"},
                "key": {"type": "string"},
                "title": {"type": "string"},
                "delta": {"type": "integer"},
                "device": {"type": "string"},
            },
            ["action"],
        ),
    },
    "start_webrtc_stream": {
        "description": "Start a low-latency WebRTC desktop video stream session.",
        "category": "desktop",
        "parameters": _obj_schema(
            {
                "session_id": {"type": "string"},
                "scale": {"type": "number", "default": 0.75},
                "fps": {"type": "integer", "default": 30},
                "monitor_index": {"type": "integer"},
                "bitrate_kbps": {"type": "integer", "default": 4500},
                "device": {"type": "string"},
            },
            ["session_id"],
        ),
    },
    "stop_webrtc_stream": {
        "description": "Stop an active WebRTC desktop stream session.",
        "category": "desktop",
        "parameters": _obj_schema({"session_id": {"type": "string"}, "device": {"type": "string"}}, ["session_id"]),
    },
    "update_fleet_agent": {"description": "Pull and stage updates on the remote fleet agent.", "category": "system", "parameters": _obj_schema({"device": {"type": "string"}})},
    # Browser (Playwright)
    "browser_navigate": {
        "description": "Navigate Playwright browser to URL.",
        "category": "browser",
        "parameters": _obj_schema(
            {
                "url": {"type": "string"},
                "wait_until": {"type": "string", "default": "networkidle"},
                "timeout": {"type": "integer", "default": 30},
                "screenshot_after_nav": {"type": "boolean", "default": False},
                "device": {"type": "string"},
            },
            ["url"],
        ),
    },
    "browser_screenshot": {
        "description": "Capture Playwright page screenshot.",
        "category": "browser",
        "parameters": _obj_schema({"full_page": {"type": "boolean", "default": False}, "device": {"type": "string"}}),
    },
    "browser_snapshot": {
        "description": "Capture current browser URL, extracted text, and interactive DOM elements.",
        "category": "browser",
        "parameters": _obj_schema({"selector": {"type": "string", "default": "body"}, "device": {"type": "string"}}),
    },
    "browser_click": {
        "description": "Click an element matching CSS/Playwright selector.",
        "category": "browser",
        "parameters": _obj_schema(
            {"selector": {"type": "string"}, "button": {"type": "string", "default": "left"}, "clicks": {"type": "integer", "default": 1}, "device": {"type": "string"}}, ["selector"]
        ),
    },
    "browser_type": {
        "description": "Type text into a browser input matched by selector.",
        "category": "browser",
        "parameters": _obj_schema(
            {
                "selector": {"type": "string"},
                "text": {"type": "string"},
                "clear_first": {"type": "boolean", "default": True},
                "submit": {"type": "boolean", "default": False},
                "device": {"type": "string"},
            },
            ["selector", "text"],
        ),
    },
    "browser_get_text": {
        "description": "Read rendered text from the active browser page or selector.",
        "category": "browser",
        "parameters": _obj_schema({"selector": {"type": "string", "default": "body"}, "device": {"type": "string"}}),
    },
    "browser_evaluate": {
        "description": "Evaluate JavaScript expression inside the active browser page.",
        "category": "browser",
        "parameters": _obj_schema({"script": {"type": "string"}, "device": {"type": "string"}}, ["script"]),
    },
    "browser_get_url": {"description": "Return current URL of active browser tab.", "category": "browser", "parameters": _obj_schema({"device": {"type": "string"}})},
    "browser_go_back": {"description": "Navigate browser history back.", "category": "browser", "parameters": _obj_schema({"device": {"type": "string"}})},
    "browser_go_forward": {"description": "Navigate browser history forward.", "category": "browser", "parameters": _obj_schema({"device": {"type": "string"}})},
    "browser_scroll": {
        "description": "Scroll active browser page vertically or horizontally.",
        "category": "browser",
        "parameters": _obj_schema({"delta_y": {"type": "integer", "default": 0}, "delta_x": {"type": "integer", "default": 0}, "device": {"type": "string"}}),
    },
    "browser_close": {"description": "Close the Playwright browser session.", "category": "browser", "parameters": _obj_schema({"device": {"type": "string"}})},
    "browser_new_page": {"description": "Open a new browser page/tab.", "category": "browser", "parameters": _obj_schema({"url": {"type": "string"}, "device": {"type": "string"}})},
    "browser_get_elements": {
        "description": "List DOM elements matching selector with text and bounding attributes.",
        "category": "browser",
        "parameters": _obj_schema({"selector": {"type": "string"}, "include_text": {"type": "boolean", "default": True}, "device": {"type": "string"}}, ["selector"]),
    },
    "browser_wait_for_selector": {
        "description": "Wait for a DOM selector to reach visible/hidden/attached state.",
        "category": "browser",
        "parameters": _obj_schema(
            {"selector": {"type": "string"}, "timeout": {"type": "integer", "default": 10}, "state": {"type": "string", "default": "visible"}, "device": {"type": "string"}}, ["selector"]
        ),
    },
    "browser_select_option": {
        "description": "Select option in a <select> dropdown by value or label.",
        "category": "browser",
        "parameters": _obj_schema({"selector": {"type": "string"}, "value": {"type": "string"}, "label": {"type": "string"}, "device": {"type": "string"}}, ["selector"]),
    },
    "browser_download_file": {
        "description": "Download a file from URL into workspace downloads.",
        "category": "browser",
        "parameters": _obj_schema({"url": {"type": "string"}, "filename": {"type": "string"}, "device": {"type": "string"}}, ["url"]),
    },
    "browser_set_viewport": {
        "description": "Switch browser viewport preset (desktop/tablet/mobile) or dimensions.",
        "category": "browser",
        "parameters": _obj_schema({"device": {"type": "string", "default": "desktop"}, "width": {"type": "integer"}, "height": {"type": "integer"}}),
    },
    "browser_expect": {
        "description": "Assert browser page text, URL substring, title, or selector visibility.",
        "category": "browser",
        "parameters": _obj_schema(
            {"text": {"type": "string"}, "url_contains": {"type": "string"}, "title_contains": {"type": "string"}, "selector": {"type": "string"}, "visible": {"type": "boolean", "default": True}}
        ),
    },
    "browser_wait_for_url": {
        "description": "Wait until current browser URL contains expected substring.",
        "category": "browser",
        "parameters": _obj_schema({"url_contains": {"type": "string"}, "timeout": {"type": "integer", "default": 15}}, ["url_contains"]),
    },
    "browser_diagnostics": {
        "description": "Collect console errors, page errors, and network diagnostics for active browser.",
        "category": "browser",
        "parameters": _obj_schema({"device": {"type": "string"}}),
    },
    "browser_compare_screenshot": {
        "description": "Compare active page screenshot against visual baseline image.",
        "category": "browser",
        "parameters": _obj_schema(
            {
                "baseline_name": {"type": "string", "default": "default"},
                "threshold": {"type": "number", "default": 0.08},
                "full_page": {"type": "boolean", "default": False},
                "update_baseline": {"type": "boolean", "default": False},
            }
        ),
    },
    "browser_session_info": {"description": "Inspect browser runtime profile, isolation wrapper, and launch configuration.", "category": "browser", "parameters": _obj_schema({})},
    # Shell, task lifecycle & multi-agent orchestration
    "terminal_exec": {
        "description": "Run a shell command in confined terminal session (alias of run_shell).",
        "category": "shell",
        "parameters": _obj_schema(
            {"command": {"type": "string"}, "working_directory": {"type": "string", "default": ""}, "timeout": {"type": "integer", "default": 0}, "device": {"type": "string"}}, ["command"]
        ),
    },
    "submit_task": {
        "description": "Submit a background diagnostic or project test task to TaskRunner.",
        "category": "system",
        "parameters": _obj_schema({"task_name": {"type": "string"}, "timeout": {"type": "integer", "default": 30}, "test_command": {"type": "string", "default": "pytest"}}, ["task_name"]),
    },
    "get_task_status": {"description": "Query status of a submitted TaskRunner task.", "category": "system", "parameters": _obj_schema({"task_id": {"type": "string"}}, ["task_id"])},
    "get_task_result": {"description": "Retrieve final output and returncode for a TaskRunner task.", "category": "system", "parameters": _obj_schema({"task_id": {"type": "string"}}, ["task_id"])},
    "cancel_task": {"description": "Cancel a running TaskRunner task.", "category": "system", "parameters": _obj_schema({"task_id": {"type": "string"}}, ["task_id"])},
    "request_approval": {
        "description": "Request operator approval for a high-risk operation.",
        "category": "system",
        "parameters": _obj_schema({"tool_name": {"type": "string"}, "reason": {"type": "string"}}, ["tool_name", "reason"]),
    },
    "approve_task": {"description": "Approve a queued human-approval task (admin only).", "category": "system", "parameters": _obj_schema({"approval_id": {"type": "string"}}, ["approval_id"])},
    "supervisor_delegate_role": {
        "description": "Resolve canonical role agent target for multi-agent delegation.",
        "category": "agents",
        "parameters": _obj_schema({"role": {"type": "string"}}, ["role"]),
    },
    "supervisor_enqueue_handoff": {
        "description": "Enqueue a staged Supervisor multi-role handoff pipeline.",
        "category": "agents",
        "parameters": _obj_schema(
            {
                "goal": {"type": "string"},
                "profile": {"type": "string", "default": "code"},
                "device_id": {"type": "string"},
                "tenant": {"type": "string"},
                "mode": {
                    "type": "string",
                    "enum": ["gated", "fanout"],
                    "description": "Optional; generated auto DAGs default to fanout, other profiles to gated.",
                },
            },
            ["goal", "device_id"],
        ),
    },
    "supervisor_recover_role_tasks": {
        "description": "Recover and re-queue failed role tasks on a target device.",
        "category": "agents",
        "parameters": _obj_schema({"role": {"type": "string"}, "device_id": {"type": "string"}}, ["role"]),
    },
    "agent_run_role": {
        "description": "Run a cataloged specialized AI agent role on the control plane.",
        "category": "agents",
        "parameters": _obj_schema({"role": {"type": "string"}, "prompt": {"type": "string"}, "target_agent": {"type": "string"}}, ["role", "prompt"]),
    },
    "agent_remember": {
        "description": "Persist a concise fact or rule into scoped long-term agent memory.",
        "category": "agents",
        "parameters": _obj_schema({"fact": {"type": "string"}, "project": {"type": "string"}, "task": {"type": "string"}}, ["fact"]),
    },
    "agent_notify": {
        "description": "Dispatch an alert to configured operator notification channels.",
        "category": "agents",
        "parameters": _obj_schema(
            {"title": {"type": "string"}, "message": {"type": "string"}, "severity": {"type": "string", "enum": ["info", "warning", "critical"], "default": "info"}}, ["title", "message"]
        ),
    },
    "agent_delegate": {
        "description": "Delegate a subtask to a specialized peer agent or catalog role.",
        "category": "agents",
        "parameters": _obj_schema(
            {"prompt": {"type": "string"}, "role": {"type": "string"}, "target_agent": {"type": "string"}, "queue": {"type": "boolean"}, "device": {"type": "string"}}, ["prompt"]
        ),
    },
    "agent_run_workflow": {
        "description": "Execute and record a deterministic multi-step workflow.",
        "category": "agents",
        "parameters": _obj_schema(
            {"name": {"type": "string"}, "steps": {"type": "array", "items": {"type": "object"}}, "device": {"type": "string"}, "stop_on_failure": {"type": "boolean", "default": True}},
            ["name", "steps"],
        ),
    },
}

for _t_name, _t_spec in _ADDITIONAL_TOOL_SPECS.items():
    TOOL_CATALOG.setdefault(_t_name, _t_spec)

_IMAGE_FIELD_KEYS = ("image_base64", "base64_data", "screenshot")


def _extract_image(res: Any) -> tuple[str, str, int | None, int | None] | None:
    """Find a base64 screenshot in a tool result (local or remote task wrapper).

    Returns (base64, mime, width, height) using the encoded image dimensions
    when available. Handles results nested under a ``result`` key, which is how
    remote device tasks are wrapped.
    """
    if not isinstance(res, dict):
        return None
    candidates: list[dict[str, Any]] = [res]
    inner = res.get("result")
    # Remote device tasks wrap the tool result one or two levels deep.
    for _ in range(3):
        if not isinstance(inner, dict):
            break
        candidates.append(inner)
        inner = inner.get("result")
    for node in candidates:
        for key in _IMAGE_FIELD_KEYS:
            raw = node.get(key)
            if not raw or not isinstance(raw, str):
                continue
            b64 = raw
            mime = str(node.get("mime_type") or res.get("mime_type") or "image/jpeg")
            if b64.startswith("data:"):
                header, _, b64 = b64.partition(",")
                if ";base64" in header:
                    mime = header[5:].split(";", 1)[0] or mime
            if not b64.strip():
                continue
            width = node.get("image_width") or node.get("width") or node.get("orig_width")
            height = node.get("image_height") or node.get("height") or node.get("orig_height")
            try:
                width = int(width) if width is not None else None
                height = int(height) if height is not None else None
            except (TypeError, ValueError):
                width = height = None
            return b64.strip(), mime, width, height
    return None


def _strip_image_fields(res: Any) -> Any:
    """Remove base64 image payloads so tool text stays small for the model."""
    if isinstance(res, dict):
        return {k: _strip_image_fields(v) for k, v in res.items() if k not in _IMAGE_FIELD_KEYS and k not in ("mime_type", "size_bytes")}
    if isinstance(res, list):
        return [_strip_image_fields(v) for v in res]
    return res


def _drop_images(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Return messages with image parts replaced by their text, for text-only models."""
    cleaned: list[dict[str, Any]] = []
    for msg in messages:
        content = msg.get("content")
        if isinstance(content, list):
            texts = [p.get("text", "") for p in content if isinstance(p, dict) and p.get("type") == "text"]
            msg = {**msg, "content": "\n".join(t for t in texts if t)}
        cleaned.append(msg)
    return cleaned


def _has_image_parts(messages: list[dict[str, Any]]) -> bool:
    for msg in messages:
        content = msg.get("content")
        if isinstance(content, list) and any(isinstance(p, dict) and p.get("type") == "image_url" for p in content):
            return True
    return False


ANTHROPIC_VERSION = "2023-06-01"


def _anthropic_append(out: list[dict[str, Any]], role: str, parts: list[dict[str, Any]]) -> None:
    """Append a message, merging with the previous one when roles repeat.

    Anthropic requires alternating user/assistant turns, but our OpenAI-style
    history can contain consecutive user messages (tool results followed by
    screenshot images).
    """
    if out and out[-1]["role"] == role:
        out[-1]["content"].extend(parts)
    else:
        out.append({"role": role, "content": parts})


def _anthropic_request_body(
    model: str,
    messages: list[dict[str, Any]],
    tools_spec: list[dict[str, Any]],
    temperature: float = 0.2,
    max_tokens: int = 4096,
) -> dict[str, Any]:
    """Translate OpenAI-style chat history + tool specs to the Messages API."""
    system_parts: list[str] = []
    converted: list[dict[str, Any]] = []
    for msg in messages:
        role = msg.get("role")
        if role == "system":
            if msg.get("content"):
                system_parts.append(str(msg["content"]))
            continue
        if role == "tool":
            _anthropic_append(
                converted,
                "user",
                [
                    {
                        "type": "tool_result",
                        "tool_use_id": msg.get("tool_call_id"),
                        "content": msg.get("content") or "",
                    }
                ],
            )
            continue
        if role == "assistant":
            parts: list[dict[str, Any]] = []
            if msg.get("content"):
                parts.append({"type": "text", "text": str(msg["content"])})
            for tc in msg.get("tool_calls") or []:
                fn = tc.get("function") or {}
                try:
                    args = json.loads(fn.get("arguments") or "{}")
                except Exception:
                    args = {}
                parts.append(
                    {
                        "type": "tool_use",
                        "id": tc.get("id") or f"toolu_{uuid.uuid4().hex[:12]}",
                        "name": fn.get("name") or "tool",
                        "input": args if isinstance(args, dict) else {},
                    }
                )
            if parts:
                _anthropic_append(converted, "assistant", parts)
            continue
        # user message: plain text or multimodal content parts
        content = msg.get("content")
        parts = []
        if isinstance(content, str):
            parts.append({"type": "text", "text": content})
        else:
            for part in content or []:
                if not isinstance(part, dict):
                    continue
                if part.get("type") == "text":
                    parts.append({"type": "text", "text": part.get("text") or ""})
                elif part.get("type") == "image_url":
                    url = str((part.get("image_url") or {}).get("url") or "")
                    header, _, b64 = url.partition(",")
                    mime = "image/jpeg"
                    if header.startswith("data:") and ";" in header:
                        mime = header[5:].split(";", 1)[0] or mime
                    if b64:
                        parts.append({"type": "image", "source": {"type": "base64", "media_type": mime, "data": b64}})
        if parts:
            _anthropic_append(converted, "user", parts)

    body: dict[str, Any] = {
        "model": model,
        "messages": converted,
        "max_tokens": max_tokens,
        "temperature": temperature,
    }
    if system_parts:
        body["system"] = "\n\n".join(system_parts)
    if tools_spec:
        body["tools"] = [
            {
                "name": (t.get("function") or {}).get("name") or "tool",
                "description": (t.get("function") or {}).get("description") or "",
                "input_schema": (t.get("function") or {}).get("parameters") or {"type": "object", "properties": {}},
            }
            for t in tools_spec
        ]
    return body


def _anthropic_response_message(data: dict[str, Any]) -> dict[str, Any]:
    """Convert a Messages API response into an OpenAI-style assistant message."""
    texts: list[str] = []
    tool_calls: list[dict[str, Any]] = []
    for block in data.get("content") or []:
        if not isinstance(block, dict):
            continue
        if block.get("type") == "text":
            texts.append(block.get("text") or "")
        elif block.get("type") == "tool_use":
            tool_calls.append(
                {
                    "id": block.get("id"),
                    "type": "function",
                    "function": {
                        "name": block.get("name"),
                        "arguments": json.dumps(block.get("input") or {}),
                    },
                }
            )
    message: dict[str, Any] = {"role": "assistant", "content": "\n".join(t for t in texts if t)}
    if tool_calls:
        message["tool_calls"] = tool_calls
    return message


def _post_anthropic(
    base_url: str,
    api_key: str,
    model: str,
    messages: list[dict[str, Any]],
    tools_spec: list[dict[str, Any]],
    temperature: float = 0.2,
    timeout: int = 60,
) -> dict[str, Any]:
    """Call the native Anthropic Messages API and return an OpenAI-style message."""
    request = urllib.request.Request(
        f"{base_url.rstrip('/')}/messages",
        data=json.dumps(_anthropic_request_body(model, messages, tools_spec, temperature)).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "x-api-key": api_key,
            "anthropic-version": ANTHROPIC_VERSION,
        },
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return _anthropic_response_message(json.loads(response.read().decode("utf-8")))


def _image_user_message(images: list[tuple[str, str, int | None, int | None, str]]) -> dict[str, Any]:
    """Build an OpenAI-compatible user message carrying screenshots as image parts."""
    parts: list[dict[str, Any]] = [
        {
            "type": "text",
            "text": ("The attached screenshot(s) show the current desktop. Coordinates are in native screen pixels; describe what you see before acting."),
        }
    ]
    for b64, mime, width, height, label in images:
        if width and height:
            parts.append({"type": "text", "text": f"{label}: {width}x{height} px"})
        else:
            parts.append({"type": "text", "text": f"{label}: screenshot"})
        parts.append(
            {
                "type": "image_url",
                "image_url": {"url": f"data:{mime};base64,{b64}", "detail": "high"},
            }
        )
    return {"role": "user", "content": parts}


def build_tool_specs(
    tool_format: str = "raw",
    device_os: str | None = None,
    category: str | None = None,
) -> list[dict[str, Any]] | dict[str, Any]:
    """Convert TOOL_CATALOG into the requested format (raw, openai, anthropic, gemini)."""
    fmt = (tool_format or "raw").lower()
    results = []

    for name, meta in TOOL_CATALOG.items():
        # Optional category filter
        if category and meta.get("category") != category.lower():
            continue

        # Optional OS filter
        is_desktop = name in DESKTOP_TOOLS
        if device_os:
            os_low = device_os.lower()
            if "linux" in os_low and is_desktop and name not in {"get_desktop_status"}:
                # Skip desktop tools for headless Linux devices unless specifically queried
                continue

        desc = meta["description"]
        params = meta.get("parameters", {"type": "object", "properties": {}})
        tier = TOOL_TIERS.get(name, RiskTier.SENSITIVE).value

        if fmt == "openai":
            results.append(
                {
                    "type": "function",
                    "function": {
                        "name": name,
                        "description": f"[Tier {tier}] {desc}",
                        "parameters": params,
                    },
                }
            )
        elif fmt == "anthropic":
            results.append(
                {
                    "name": name,
                    "description": f"[Tier {tier}] {desc}",
                    "input_schema": params,
                }
            )
        elif fmt == "gemini":
            results.append(
                {
                    "name": name,
                    "description": f"[Tier {tier}] {desc}",
                    "parameters": params,
                }
            )
        else:
            # raw format
            results.append(
                {
                    "name": name,
                    "description": desc,
                    "category": meta.get("category", "general"),
                    "tier": tier,
                    "parameters": params,
                }
            )

    return results


def resolve_device_record(conn, target: str | None, tenant: str = "default") -> dict | None:
    """Resolve a target device string (ID, name, hostname, prefix) to device record."""
    if not target or str(target).strip().lower() in ("local", "host", "droplet"):
        return None
    raw = str(target).strip()
    low = raw.lower()

    # 1. Exact ID
    row = conn.execute("SELECT * FROM devices WHERE id=? AND tenant=? AND revoked=0", (raw, tenant)).fetchone()
    if row:
        return dict(row)

    # 2. Exact Name or Hostname (case-insensitive)
    row = conn.execute(
        "SELECT * FROM devices WHERE (LOWER(name)=? OR LOWER(hostname)=?) AND tenant=? AND revoked=0",
        (low, low, tenant),
    ).fetchone()
    if row:
        return dict(row)

    # 3. ID Prefix
    rows = conn.execute(
        "SELECT * FROM devices WHERE id LIKE ? AND tenant=? AND revoked=0",
        (f"{raw}%", tenant),
    ).fetchall()
    if len(rows) == 1:
        return dict(rows[0])

    return None


def find_default_windows_device(conn, tenant: str = "default") -> dict | None:
    """Find the primary active Windows device in the fleet."""
    # 1. Online Windows workstation
    rows = conn.execute("SELECT * FROM devices WHERE tenant=? AND revoked=0 ORDER BY last_seen DESC", (tenant,)).fetchall()
    for r in rows:
        os_str = (r["os"] or "").lower()
        if "win" in os_str and r["status"] == "online":
            return dict(r)
    # 2. Any online device with desktop_enabled in policy
    for r in rows:
        if r["status"] == "online":
            try:
                p = json.loads(r["policy_json"] or "{}")
                if p.get("desktop_enabled"):
                    return dict(r)
            except Exception:
                pass
    # 3. Any Windows machine
    for r in rows:
        if "win" in (r["os"] or "").lower():
            return dict(r)
    return None


class AIExecuteIn(BaseModel):
    tool: str
    device: str | None = None
    args: dict = Field(default_factory=dict)
    timeout: int = 30
    tenant: str | None = None
    approval_id: str | None = None  # recorded approval for Tier >=3 local execution (R-P0-03)


class AIAgentIn(BaseModel):
    prompt: str
    device: str | None = None
    provider: str = "openai"  # openai | anthropic | gemini | groq | deepseek | ollama | auto
    model: str | None = None
    api_key: str | None = None
    base_url: str | None = None
    max_steps: int = 8
    temperature: float = 0.2
    tenant: str | None = None


class ChatCompletionMessage(BaseModel):
    role: str
    content: str | None = None
    name: str | None = None


class ChatCompletionIn(BaseModel):
    model: str = "ai-bridge-agent"
    messages: list[ChatCompletionMessage]
    stream: bool = False
    temperature: float | None = 0.7
    max_tokens: int | None = None
    device: str | None = None
    api_key: str | None = None


class AISettingsIn(BaseModel):
    provider: str = "openai"  # openai | anthropic | gemini | groq | deepseek | ollama | custom
    model: str | None = None
    api_key: str | None = None
    base_url: str | None = None
    test_connection: bool = True
    clear: bool = False


class ChatMessage(BaseModel):
    role: str
    content: str | None = None
    name: str | None = None
    screenshot: str | None = None


class AIChatIn(BaseModel):
    messages: list[ChatMessage]
    provider: str | None = None
    model: str | None = None
    api_key: str | None = None
    base_url: str | None = None
    device: str | None = "auto"
    tenant: str | None = None


def mask_key(k: str) -> str:
    if not k:
        return ""
    if len(k) <= 8:
        return "****"
    return f"{k[:7]}...{k[-4:]}"


def _normalize_custom_base_url(raw_url: str | None) -> str:
    url = (raw_url or "").strip().rstrip("/")
    for suffix in ("/chat/completions", "/completions", "/models"):
        if url.lower().endswith(suffix):
            url = url[: -len(suffix)].rstrip("/")
    return url


def validate_llm_key(
    provider: str,
    api_key: str,
    base_url: str | None = None,
    model: str | None = None,
) -> tuple[bool, str]:
    """Test connection with the provider to verify the API key is active."""
    p = provider.lower().strip()
    key = api_key.strip()
    if p == "ollama":
        return True, "Ollama local provider selected."
    if p == "custom":
        url = _normalize_custom_base_url(base_url)
        if not url:
            return False, "Base URL is required for custom AI provider (e.g. https://openrouter.ai/api/v1)."
        if not (url.startswith("http://") or url.startswith("https://")):
            return False, "Base URL must start with http:// or https://"

        headers = {"User-Agent": "AI-Bridge/0.3"}
        if key:
            headers["Authorization"] = f"Bearer {key}"

        models_auth_error: str | None = None
        # 1. Probe /models
        try:
            req = urllib.request.Request(f"{url}/models", headers=headers)
            with urllib.request.urlopen(req, timeout=12) as resp:
                if 200 <= resp.status < 300:
                    return True, "Custom AI endpoint verified successfully via /models."
        except urllib.error.HTTPError as err:
            if err.code in (401, 403):
                err_msg = err.read().decode("utf-8", errors="replace") if err.fp else ""
                models_auth_error = f"Custom AI endpoint rejected key (HTTP {err.code}): {err_msg[:160]}"
            # Continue to /chat/completions probe in case /models is not exposed
        except Exception:
            pass

        # 2. Probe /chat/completions
        try:
            test_payload = {
                "model": model or "gpt-4o-mini",
                "messages": [{"role": "user", "content": "ping"}],
                "max_tokens": 1,
            }
            req2 = urllib.request.Request(
                f"{url}/chat/completions",
                data=json.dumps(test_payload).encode("utf-8"),
                headers={**headers, "Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req2, timeout=12) as resp:
                if 200 <= resp.status < 300:
                    return True, "Custom AI endpoint verified successfully via /chat/completions."
        except urllib.error.HTTPError as err:
            err_msg = err.read().decode("utf-8", errors="replace") if err.fp else ""
            if err.code in (401, 403):
                return False, f"Custom AI endpoint rejected key (HTTP {err.code}): {err_msg[:160]}"
            if err.code in (400, 404, 422):
                if models_auth_error and err.code == 404:
                    return False, models_auth_error
                return True, "Custom AI endpoint reached and authenticated."
            return False, f"Custom AI endpoint returned HTTP {err.code}: {err_msg[:160]}"
        except Exception as exc:
            if models_auth_error:
                return False, models_auth_error
            return False, f"Could not reach Custom AI endpoint at {url}: {exc}"

        return True, "Custom AI endpoint connection configured."

    if not key:
        return False, "API key cannot be empty."

    try:
        if p == "openai":
            req = urllib.request.Request("https://api.openai.com/v1/models", headers={"Authorization": f"Bearer {key}", "User-Agent": "AI-Bridge/0.3"})
            with urllib.request.urlopen(req, timeout=12) as resp:
                if 200 <= resp.status < 300:
                    return True, "OpenAI connection verified successfully."
        elif p == "groq":
            req = urllib.request.Request("https://api.groq.com/openai/v1/models", headers={"Authorization": f"Bearer {key}", "User-Agent": "AI-Bridge/0.3"})
            with urllib.request.urlopen(req, timeout=12) as resp:
                if 200 <= resp.status < 300:
                    return True, "Groq connection verified successfully."
        elif p == "deepseek":
            req = urllib.request.Request("https://api.deepseek.com/models", headers={"Authorization": f"Bearer {key}", "User-Agent": "AI-Bridge/0.3"})
            with urllib.request.urlopen(req, timeout=12) as resp:
                if 200 <= resp.status < 300:
                    return True, "DeepSeek connection verified successfully."
        elif p == "gemini":
            req = urllib.request.Request(f"https://generativelanguage.googleapis.com/v1beta/models?key={key}", headers={"User-Agent": "AI-Bridge/0.3"})
            with urllib.request.urlopen(req, timeout=12) as resp:
                if 200 <= resp.status < 300:
                    return True, "Google Gemini connection verified successfully."
        elif p == "anthropic":
            payload = {"model": "claude-3-5-sonnet-20241022", "max_tokens": 1, "messages": [{"role": "user", "content": "ping"}]}
            req = urllib.request.Request(
                "https://api.anthropic.com/v1/messages",
                data=json.dumps(payload).encode("utf-8"),
                headers={"x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json", "User-Agent": "AI-Bridge/0.3"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=12) as resp:
                if 200 <= resp.status < 300:
                    return True, "Anthropic Claude connection verified successfully."
        elif p == "ollama":
            return True, "Ollama connection configured."
        else:
            return False, f"Unsupported provider: {p}"
    except urllib.error.HTTPError as err:
        err_msg = err.read().decode("utf-8") if err.fp else ""
        try:
            err_json = json.loads(err_msg)
            msg = err_json.get("error", {}).get("message") or err_json.get("message") or err_msg
        except Exception:
            msg = err_msg or str(err)
        return False, f"Provider rejected key (HTTP {err.code}): {msg[:180]}"
    except Exception as exc:
        return False, f"Could not reach provider: {exc}"
    return False, "Validation failed."


def extract_bearer_token(auth_header: str | None) -> str | None:
    if not auth_header:
        return None
    header = auth_header.strip()
    if header.lower().startswith("bearer "):
        return header[7:].strip() or None
    return header or None


def attach_ai_routes(
    app,
    conn,
    task_cond,
    notify_tasks: Callable[[], None],
    auth_context: Callable,
    require_role: Callable,
    get_effective_device_policy: Callable,
    audit: Callable,
    resolve_tenant: Callable | None = None,
):
    """Attach the complete AI API integration routes to the control plane FastAPI app."""

    def _resolve_auth(req: Request, x_admin_token: str | None, x_session_token: str | None):
        """Unified auth checking supporting standard Authorization: Bearer <token>."""
        auth_hdr = req.headers.get("authorization")
        bearer = extract_bearer_token(auth_hdr)

        # Check session token
        eff_session = x_session_token or bearer
        eff_admin = x_admin_token or bearer

        # Let auth_context determine actor and role
        try:
            return auth_context(eff_admin, eff_session)
        except Exception:
            # Check if bearer matches legacy admin token directly
            admin_tok = getattr(app.state, "admin_token", "")
            if bearer and admin_tok and bearer == admin_tok:
                return "admin-token", "admin"
            raise HTTPException(status_code=401, detail="Authentication required (provide Bearer token, X-Admin-Token, or X-Session-Token).")

    # 1. Tools Catalog Endpoint
    @app.get("/api/ai/tools")
    def get_ai_tools(
        req: Request,
        format: str = "raw",
        device: str | None = None,
        category: str | None = None,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
    ):
        """Return available AI tools in raw JSON Schema, OpenAI, Anthropic Claude, or Gemini format."""
        _resolve_auth(req, x_admin_token, x_session_token)

        dev_os = None
        if device and device.lower() not in ("local", "host"):
            dev_rec = resolve_device_record(conn, device)
            if dev_rec:
                dev_os = dev_rec.get("os")

        tools_list = build_tool_specs(tool_format=format, device_os=dev_os, category=category)
        return {"ok": True, "format": format, "count": len(tools_list), "tools": tools_list}

    # 2. Synchronous AI Tool Execution Endpoint
    @app.post("/api/ai/execute")
    async def execute_ai_tool(
        body: AIExecuteIn,
        req: Request,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
    ):
        """Direct synchronous execution of any tool on any device.

        Wait for the result and return it in a single response.
        """
        actor, role = _resolve_auth(req, x_admin_token, x_session_token)
        if resolve_tenant is not None:
            body = body.model_copy(update={"tenant": resolve_tenant(body.tenant, req)})
        # A viewer may read the fleet but must never execute a tool: the local
        # branch below runs on the control-plane host itself.
        require_role("operator", x_admin_token, x_session_token, req.headers.get("authorization"))
        from . import plane_state as _plane_state

        if _plane_state.load_emergency_stop(conn):
            raise HTTPException(status_code=403, detail="Emergency stop is active; no tool executions accepted.")

        tool = normalize_tool_name(body.tool.strip())
        tier = TOOL_TIERS.get(tool)
        if tier is None:
            raise HTTPException(status_code=400, detail=f"Unknown tool: '{tool}'. Query /api/ai/tools for valid tools.")

        # Determine target device
        target = body.device
        if (not target or target.lower() in ("auto", "windows")) and tool in DESKTOP_TOOLS:
            win_dev = find_default_windows_device(conn, body.tenant)
            if win_dev:
                target = win_dev["id"]

        is_local = not target or target.lower() in ("local", "host", "droplet")
        dev_rec = None if is_local else resolve_device_record(conn, target, body.tenant)

        if not is_local and dev_rec is None:
            # Device requested but not found
            devices = conn.execute("SELECT id, name, hostname, os, status FROM devices WHERE tenant=? AND revoked=0", (body.tenant,)).fetchall()
            avail = [f"'{d['name']}' (id: {d['id']}, os: {d['os']}, status: {d['status']})" for d in devices]
            raise HTTPException(
                status_code=404,
                detail=f"Device '{target}' not found in tenant '{body.tenant}'. Available: [{', '.join(avail) if avail else 'None'}], or use 'local'.",
            )

        start_time = time.time()

        # Handle local execution (R-P0-03): OFF by default. Only an
        # admin with AI_BRIDGE_ALLOW_LOCAL_EXECUTION=1 may run tools on
        # the control-plane host, and Tier >=3 needs a recorded approval.
        # Pure DB reads (list_devices, remote get_device_status) are not
        # host execution and stay available to operators.
        if is_local:
            _needs_host = tool not in ("list_devices",) and not (
                tool == "get_device_status" and str((body.args or {}).get("device_id") or (body.args or {}).get("id") or "local").strip().lower() not in ("", "local", "host", "droplet")
            )
            if _needs_host:
                if role != "admin" or os.environ.get("AI_BRIDGE_ALLOW_LOCAL_EXECUTION", "0") != "1":
                    audit(actor, "local", tool, body.args, "denied", tenant=body.tenant)
                    return JSONResponse(
                        status_code=403,
                        content={"ok": False, "status": "denied", "tool": tool, "error": "Local execution is disabled by default (AI_BRIDGE_ALLOW_LOCAL_EXECUTION=1 + admin role required)."},
                    )
                if tier.value >= 3:
                    _ap = None
                    if body.approval_id:
                        _ap = conn.execute("SELECT * FROM approvals WHERE id=?", (body.approval_id,)).fetchone()
                    _allowed_ap_tools = (tool,) if tier.value >= 4 else (tool, "execute_workflow", "workflow")
                    if (
                        _ap is not None
                        and _ap["status"] == "approved"
                        and (_ap["expires_at"] is None or _ap["expires_at"] > time.time())
                        and _ap["tool"] in _allowed_ap_tools
                    ):
                        _ap_tenant = _ap["tenant"] if "tenant" in _ap.keys() else None
                        if _ap_tenant and _ap_tenant != body.tenant:
                            _ap = None
                    else:
                        _ap = None
                    if body.approval_id and _ap is None:
                        audit(actor, "local", tool, body.args, "denied", tenant=body.tenant)
                        return JSONResponse(
                            status_code=409, content={"ok": False, "status": "denied", "tool": tool, "error": "Provided approval is not approved, has expired, or does not cover this tool."}
                        )
                    if _ap is None:
                        _new_ap = uuid.uuid4().hex[:12]
                        _ttl = max(60, int(os.environ.get("AI_BRIDGE_APPROVAL_TTL_SECONDS", "3600")))
                        _prow = conn.execute("SELECT MAX(version) AS version FROM policies").fetchone()
                        _pver = _prow["version"] or 0
                        conn.execute(
                            "INSERT INTO approvals (id, task_id, tool, reason, tenant, created_at, expires_at, policy_version) VALUES (?,?,?,?,?,?,?,?)",
                            (_new_ap, None, tool, f"Tier-{tier.value} local execution requires human approval.", body.tenant, time.time(), time.time() + _ttl, _pver),
                        )
                        conn.commit()
                        audit(actor, "local", tool, body.args, "needs_approval", tenant=body.tenant)
                        return {
                            "ok": False,
                            "status": "needs_approval",
                            "tool": tool,
                            "device": "local",
                            "device_id": "local",
                            "approval_id": _new_ap,
                            "tier": tier.value,
                            "note": "Local execution requires human approval in the AI Bridge dashboard or via POST /api/approvals/{approval_id}.",
                        }
            try:
                if tool == "list_devices":
                    rows = conn.execute(
                        "SELECT d.id, d.name, d.hostname, d.os, d.status, d.last_seen,"
                        " COALESCE(m.tags_json, '[]') AS tags_json FROM devices d"
                        " LEFT JOIN device_metadata m ON m.device_id = d.id"
                        " WHERE d.tenant=? AND d.revoked=0 ORDER BY d.last_seen DESC",
                        (body.tenant,),
                    ).fetchall()
                    res = {"devices": [dict(r) for r in rows]}
                elif tool == "get_device_status":
                    d_arg = str((body.args or {}).get("device_id") or (body.args or {}).get("id") or "local").strip()
                    if d_arg.lower() in ("", "local", "host", "droplet"):
                        res = {"device_id": "local", "status": "online", **dispatch("get_resource_usage", {}, is_admin=(role == "admin"))}
                    else:
                        d_rec = resolve_device_record(conn, d_arg, body.tenant)
                        if d_rec is None:
                            raise HTTPException(status_code=404, detail=f"Device '{d_arg}' not found in tenant '{body.tenant}'.")
                        res = d_rec
                else:
                    res = dispatch(tool, body.args, is_admin=(role == "admin"))
                duration_ms = int((time.time() - start_time) * 1000)
                audit(actor, "local", tool, body.args, "completed", tenant=body.tenant)
                return {
                    "ok": True,
                    "status": "completed",
                    "tool": tool,
                    "device": "local",
                    "device_id": "local",
                    "result": res,
                    "duration_ms": duration_ms,
                }
            except PermissionError as exc:
                audit(actor, "local", tool, body.args, "denied", tenant=body.tenant)
                return JSONResponse(status_code=403, content={"ok": False, "status": "denied", "tool": tool, "error": str(exc)})
            except Exception as exc:
                audit(actor, "local", tool, body.args, "failed", tenant=body.tenant)
                return JSONResponse(status_code=500, content={"ok": False, "status": "failed", "tool": tool, "error": str(exc)})

        # Remote device execution via the ONE task-creation service (R-P0-10):
        # policy check, approval gate, tenant scoping, takeover + durable
        # e-stop — no second copy of the approval logic here.
        created = task_service_mod.create_task(
            conn,
            actor=actor,
            role=role,
            tenant=body.tenant,
            device_id=dev_rec["id"],
            tool=tool,
            args=body.args,
            human_initiated=False,
            device_row=dev_rec,
            get_effective_device_policy=get_effective_device_policy,
            get_current_policy=None,
            notify=notify_tasks,
            audit_fn=audit,
        )
        if created["status"] == "needs_approval":
            return {
                "ok": False,
                "status": "needs_approval",
                "tool": tool,
                "device_id": dev_rec["id"],
                "device_name": dev_rec["name"],
                "task_id": created["task_id"],
                "approval_id": created["approval_id"],
                "tier": created["tier"],
                "note": "Operation requires human approval in the AI Bridge dashboard or via POST /api/approvals/{approval_id}.",
            }
        task_id = created["task_id"]

        # Await completion
        wait_seconds = max(1, min(int(body.timeout or 30), 120))
        deadline = time.time() + wait_seconds

        while time.time() < deadline:
            task_row = conn.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
            if task_row and task_row["status"] in ("completed", "failed", "cancelled", "timed_out"):
                duration_ms = int((time.time() - start_time) * 1000)
                st = task_row["status"]
                raw_res = task_row["result"] or ""
                # Parse JSON if possible
                try:
                    parsed_res = json.loads(raw_res)
                except Exception:
                    parsed_res = raw_res

                if st == "completed":
                    return {
                        "ok": True,
                        "status": "completed",
                        "tool": tool,
                        "device_id": dev_rec["id"],
                        "device_name": dev_rec["name"],
                        "task_id": task_id,
                        "result": parsed_res,
                        "duration_ms": duration_ms,
                    }
                else:
                    return {
                        "ok": False,
                        "status": st,
                        "tool": tool,
                        "device_id": dev_rec["id"],
                        "device_name": dev_rec["name"],
                        "task_id": task_id,
                        "error": parsed_res,
                        "duration_ms": duration_ms,
                    }

            rem = deadline - time.time()
            if rem <= 0:
                break
            await asyncio.sleep(min(0.1, rem))

        # Still running
        return {
            "ok": False,
            "status": "running",
            "tool": tool,
            "device_id": dev_rec["id"],
            "device_name": dev_rec["name"],
            "task_id": task_id,
            "note": f"Task submitted to '{dev_rec['name']}' is still executing. Retrieve final result with GET /api/tasks/{task_id}.",
        }

    # 3. Autonomous AI Agent Loop Endpoint
    @app.post("/api/ai/agent")
    async def run_autonomous_agent(
        body: AIAgentIn,
        req: Request,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
    ):
        """Autonomous ReAct agent that accepts a natural language instruction,
        calls tools across your connected devices, and returns the final answer.
        """
        return await _run_autonomous_agent_impl(
            body,
            req,
            x_admin_token=x_admin_token,
            x_session_token=x_session_token,
        )

    async def _run_autonomous_agent_impl(
        body: AIAgentIn,
        req: Request,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        on_event: Callable[[dict[str, Any]], None] | None = None,
    ):
        """Autonomous ReAct agent that accepts a natural language instruction,
        calls tools across your connected devices, and returns the final answer.
        """
        actor, role = _resolve_auth(req, x_admin_token, x_session_token)
        # R-P0-12: resolve the caller's tenant (None default -> session tenant).
        body = body.model_copy(update={"tenant": resolve_tenant(body.tenant, req)})

        # Determine LLM Provider, Model and API Key
        provider = (body.provider or "").lower().strip()
        if not provider or provider == "auto":
            def_p = conn.execute("SELECT value FROM settings WHERE key='ai_default_provider'").fetchone()
            provider = (def_p["value"] if def_p and def_p["value"] else "openai").lower().strip()

        api_key = body.api_key or req.headers.get("x-llm-api-key") or req.headers.get("x-openai-api-key")
        if not api_key:
            row = conn.execute("SELECT value FROM settings WHERE key=?", (f"ai_{provider}_key",)).fetchone()
            if row and row["value"]:
                api_key = str(row["value"]).strip()
        if not api_key and provider == "openai":
            row = conn.execute("SELECT value FROM settings WHERE key='ai_default_key'").fetchone()
            if row and row["value"]:
                api_key = str(row["value"]).strip()
        if not api_key:
            api_key = (
                os.environ.get(f"AI_BRIDGE_{provider.upper()}_API_KEY")
                or os.environ.get(f"{provider.upper()}_API_KEY")
                or (os.environ.get("AI_BRIDGE_CUSTOM_API_KEY") if provider == "custom" else None)
                or os.environ.get("AI_BRIDGE_OPENAI_API_KEY")
                or os.environ.get("OPENAI_API_KEY")
            )

        model = body.model
        if not model:
            if provider == "custom":
                custom_m = conn.execute("SELECT value FROM settings WHERE key='ai_custom_model'").fetchone()
                if custom_m and custom_m["value"]:
                    model = str(custom_m["value"]).strip()
            if not model:
                def_m = conn.execute("SELECT value FROM settings WHERE key='ai_default_model'").fetchone()
                if def_m and def_m["value"]:
                    model = str(def_m["value"]).strip()

        base_url = _normalize_custom_base_url(body.base_url) if provider == "custom" and body.base_url else body.base_url
        if not base_url:
            if provider == "custom":
                custom_u = conn.execute("SELECT value FROM settings WHERE key='ai_custom_base_url'").fetchone()
                if custom_u and custom_u["value"]:
                    base_url = _normalize_custom_base_url(str(custom_u["value"]))
                if not base_url:
                    base_url = _normalize_custom_base_url(os.environ.get("AI_BRIDGE_CUSTOM_BASE_URL", ""))
            else:
                base_url = (
                    "https://api.groq.com/openai/v1"
                    if provider == "groq"
                    else "https://api.deepseek.com/v1"
                    if provider == "deepseek"
                    else "https://generativelanguage.googleapis.com/v1beta/openai"
                    if provider == "gemini"
                    else "https://api.anthropic.com/v1"
                    if provider == "anthropic"
                    else "http://localhost:11434/v1"
                    if provider == "ollama"
                    else "https://api.openai.com/v1"
                )

        # Fetch devices in tenant for context
        devices = conn.execute("SELECT id, name, hostname, os, status FROM devices WHERE tenant=? AND revoked=0", (body.tenant,)).fetchall()
        dev_list_str = "\n".join([f"- {d['name']} (ID: {d['id']}, OS: {d['os']}, Status: {d['status']})" for d in devices])

        system_prompt = (
            f"You are the AI Bridge fleet controller agent.\n"
            f"You have direct control over the user's computer fleet:\n"
            f"{dev_list_str if dev_list_str else '- local (the AI Bridge host)'}\n\n"
            f"Guidelines:\n"
            f"1. To run terminal commands on Linux servers or workstations, use 'run_shell' with the appropriate device.\n"
            f"2. To control Windows workstations with GUI automation, first call 'take_screenshot' (or 'set_of_marks_screenshot'), inspect the returned image, then use "
            f"'mouse_click', 'keyboard_type', etc.\n"
            f"3. Screenshot coordinates are native screen pixels. Click what you see in the latest image; never guess.\n"
            f"4. When you need to inspect, edit, or create files, use the file tools.\n"
            f"5. Provide clear, concise summaries of your actions and results."
        )

        # If custom provider is requested without base_url
        if provider == "custom" and not base_url:
            return JSONResponse(status_code=400, content={"ok": False, "error": "Custom AI Provider requires a Base URL configured in Settings or passed in 'base_url'."})

        # If no external LLM key is configured, perform smart intent execution
        if not api_key and provider not in ("ollama", "custom"):
            # Smart intent handling for common operations
            prompt_low = body.prompt.lower().strip()

            # Screenshot intent
            if "screenshot" in prompt_low:
                win_dev = find_default_windows_device(conn, body.tenant)
                target = win_dev["name"] if win_dev else "local"
                exec_in = AIExecuteIn(tool="take_screenshot", device=target, tenant=body.tenant)
                res = await execute_ai_tool(exec_in, req, x_admin_token=x_admin_token, x_session_token=x_session_token)
                image = _extract_image(res) if isinstance(res, dict) else None
                return {
                    "ok": True,
                    "provider": "smart-intent",
                    "response": f"Captured screenshot from {target}.",
                    "steps": [{"tool": "take_screenshot", "device": target, "result": res}],
                    "screenshot": image[0] if image else None,
                    "screenshot_mime": image[1] if image else None,
                }

            # Device list intent
            if "device" in prompt_low or "fleet" in prompt_low or "list" in prompt_low:
                return {
                    "ok": True,
                    "provider": "smart-intent",
                    "response": f"Enrolled fleet devices:\n{dev_list_str if dev_list_str else 'No remote devices enrolled yet.'}",
                    "steps": [{"tool": "list_devices", "device": "local", "result": [dict(d) for d in devices]}],
                }

            # Shell intent: e.g. "run shell <cmd> on <device>" or "uptime on ubuntu"
            m = re.search(r"run\s+(?:shell\s+|command\s+)?['\"]?([^'\"]+)['\"]?\s+on\s+([a-zA-Z0-9_\-]+)", body.prompt, re.IGNORECASE)
            if m:
                cmd = m.group(1).strip()
                dev = m.group(2).strip()
                exec_in = AIExecuteIn(tool="run_shell", device=dev, args={"command": cmd}, tenant=body.tenant)
                res = await execute_ai_tool(exec_in, req, x_admin_token=x_admin_token, x_session_token=x_session_token)
                return {
                    "ok": True,
                    "provider": "smart-intent",
                    "response": f"Executed `{cmd}` on {dev}:\n```\n{json.dumps(res.get('result', ''), indent=2)}\n```",
                    "steps": [{"tool": "run_shell", "device": dev, "args": {"command": cmd}, "result": res}],
                }

            return {
                "ok": False,
                "error": "No LLM API key provided. Pass your OpenAI, Claude, Gemini, or Groq API key in 'api_key' or header 'X-LLM-Key' for multi-step autonomous reasoning.",
                "hint": "You can also use /api/ai/execute to invoke any of the 49 device tools directly with zero configuration.",
            }

        # Multi-turn autonomous tool execution loop. Anthropic uses its native
        # Messages API; every other provider is OpenAI-compatible.
        if not base_url:
            base_url = "https://api.anthropic.com/v1" if provider == "anthropic" else "https://api.openai.com/v1"
        if not model:
            model = "gpt-4o" if provider == "openai" else "claude-3-5-sonnet-20241022" if provider == "anthropic" else "default"

        is_anthropic = provider == "anthropic"
        tools_spec = build_tool_specs(tool_format="openai")

        # Dynamically attach tools from enabled external MCP servers
        # (explicit column loader in control/db.py — never SELECT *).
        mcp_dispatch_map: dict[str, tuple[dict[str, Any], str]] = {}
        try:
            mcp_rows = dbmod.list_enabled_mcp_servers(conn, body.tenant)
            for srv_row in mcp_rows:
                s_dict = dict(srv_row)
                try:
                    s_tools = json.loads(s_dict.get("tools_json") or "[]")
                except Exception:
                    s_tools = []
                for t in s_tools:
                    if not isinstance(t, dict) or not t.get("name"):
                        continue
                    formatted = format_mcp_tool_for_llm(t, s_dict["id"], s_dict["name"], tool_format="openai")
                    q_name = formatted["function"]["name"]
                    tools_spec.append(formatted)
                    mcp_dispatch_map[q_name] = (s_dict, t["name"])
        except Exception:
            pass

        messages = [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": body.prompt},
        ]
        steps_taken = []
        max_steps = max(1, min(int(body.max_steps or 8), 20))
        vision_enabled = True

        for step_idx in range(max_steps):
            req_headers = {"Content-Type": "application/json"}
            if is_anthropic:
                req_headers["x-api-key"] = api_key or ""
                req_headers["anthropic-version"] = ANTHROPIC_VERSION
            elif api_key:
                req_headers["Authorization"] = f"Bearer {api_key}"
            elif provider == "ollama":
                req_headers["Authorization"] = "Bearer ollama"

            def _post_llm(msgs: list[dict[str, Any]]) -> dict[str, Any]:
                if is_anthropic:
                    return _post_anthropic(base_url, api_key or "", model, msgs, tools_spec, body.temperature, timeout=90)
                payload_obj = {
                    "model": model,
                    "messages": msgs,
                    "tools": tools_spec,
                    "tool_choice": "auto",
                    "temperature": body.temperature,
                }
                request_obj = urllib.request.Request(
                    f"{base_url.rstrip('/')}/chat/completions",
                    data=json.dumps(payload_obj).encode("utf-8"),
                    headers=req_headers,
                    method="POST",
                )
                with urllib.request.urlopen(request_obj, timeout=60) as resp:
                    return json.loads(resp.read().decode("utf-8"))

            try:
                resp_data = _post_llm(messages)
            except urllib.error.HTTPError as err:
                err_text = err.read().decode("utf-8") if err.fp else str(err)
                # A text-only model rejects image parts. Retry once without them
                # so screenshots never break the whole agent run.
                if vision_enabled and _has_image_parts(messages):
                    vision_enabled = False
                    messages = _drop_images(messages)
                    try:
                        resp_data = _post_llm(messages)
                    except urllib.error.HTTPError as retry_err:
                        retry_text = retry_err.read().decode("utf-8") if retry_err.fp else str(retry_err)
                        return JSONResponse(status_code=retry_err.code, content={"ok": False, "error": f"LLM API error ({retry_err.code}): {retry_text}"})
                    except Exception as exc:
                        return JSONResponse(status_code=502, content={"ok": False, "error": f"Could not reach LLM provider at {base_url}: {exc}"})
                else:
                    return JSONResponse(status_code=err.code, content={"ok": False, "error": f"LLM API error ({err.code}): {err_text}"})
            except Exception as exc:
                return JSONResponse(status_code=502, content={"ok": False, "error": f"Could not reach LLM provider at {base_url}: {exc}"})

            if is_anthropic:
                message = resp_data
            else:
                message = (resp_data.get("choices") or [{}])[0].get("message", {})
            tool_calls = message.get("tool_calls") or []

            # If no tool calls, model has produced the final answer
            if not tool_calls:
                final_content = message.get("content") or ""
                return {
                    "ok": True,
                    "provider": provider,
                    "model": model,
                    "response": final_content,
                    "steps": steps_taken,
                }

            # Append assistant message with tool calls
            messages.append(message)

            # Execute tool calls. Screenshots are collected separately so they
            # can be sent as real image parts (not base64 text) after every tool
            # message, which keeps the OpenAI message ordering valid.
            images: list[tuple[str, str, int | None, int | None, str]] = []
            for tc in tool_calls:
                fn = tc.get("function", {})
                t_name = fn.get("name")
                try:
                    t_args = json.loads(fn.get("arguments", "{}"))
                except Exception:
                    t_args = {}

                if t_name in mcp_dispatch_map:
                    srv, orig_tool = mcp_dispatch_map[t_name]
                    if on_event:
                        on_event({"type": "tool_start", "step": step_idx + 1, "tool": t_name, "device": f"mcp:{srv['name']}"})
                    policy_check = enforce_mcp_tool_policy(conn, srv, orig_tool, t_args, actor=actor)
                    if not policy_check.get("allowed", True):
                        exec_res = {
                            "ok": False,
                            "status": policy_check.get("status", "denied"),
                            "approval_id": policy_check.get("approval_id"),
                            "error": policy_check.get("error"),
                        }
                    else:
                        try:
                            extra_h = json.loads(srv.get("headers_json") or "{}")
                        except Exception:
                            extra_h = {}
                        try:
                            srv = ensure_valid_mcp_token(conn, srv)
                            mcp_res = execute_mcp_tool(
                                url=srv["url"],
                                tool_name=orig_tool,
                                arguments=t_args,
                                auth_header=srv.get("auth_header") or "",
                                auth_token=srv.get("auth_token") or "",
                                extra_headers=extra_h,
                            )
                            exec_res = mcp_res.get("result", mcp_res)
                        except Exception as exc:
                            exec_res = {"ok": False, "error": f"MCP execution error: {exc}"}

                    if on_event:
                        on_event(
                            {
                                "type": "tool_result",
                                "step": step_idx + 1,
                                "tool": t_name,
                                "device": f"mcp:{srv['name']}",
                                "ok": not (isinstance(exec_res, dict) and exec_res.get("ok") is False),
                            }
                        )

                    steps_taken.append(
                        {
                            "step": step_idx + 1,
                            "tool": t_name,
                            "device": f"mcp:{srv['name']}",
                            "args": t_args,
                            "result": exec_res,
                        }
                    )
                    messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": tc.get("id"),
                            "name": t_name,
                            "content": json.dumps(_strip_image_fields(exec_res), default=str)[:20000],
                        }
                    )
                else:
                    t_device = t_args.pop("device", None) or body.device
                    if on_event:
                        on_event({"type": "tool_start", "step": step_idx + 1, "tool": t_name, "device": t_device or "local"})
                    exec_in = AIExecuteIn(tool=t_name, device=t_device, args=t_args, tenant=body.tenant)
                    try:
                        exec_res = await execute_ai_tool(exec_in, req, x_admin_token=x_admin_token, x_session_token=x_session_token)
                        if isinstance(exec_res, Response):
                            try:
                                exec_res = json.loads(exec_res.body.decode("utf-8"))
                            except Exception:
                                exec_res = {"ok": False, "error": f"Tool returned HTTP {exec_res.status_code}"}
                    except HTTPException as http_exc:
                        exec_res = {"ok": False, "status_code": http_exc.status_code, "error": http_exc.detail}
                    if on_event:
                        on_event(
                            {
                                "type": "tool_result",
                                "step": step_idx + 1,
                                "tool": t_name,
                                "device": t_device or "local",
                                "ok": not (isinstance(exec_res, dict) and exec_res.get("ok") is False),
                            }
                        )

                    steps_taken.append(
                        {
                            "step": step_idx + 1,
                            "tool": t_name,
                            "device": t_device or "local",
                            "args": t_args,
                            "result": exec_res,
                        }
                    )

                    image = _extract_image(exec_res) if isinstance(exec_res, dict) else None
                    if image:
                        images.append((image[0], image[1], image[2], image[3], t_name))

                    # Text-only tool response: base64 stays out of the model context.
                    messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": tc.get("id"),
                            "name": t_name,
                            "content": json.dumps(_strip_image_fields(exec_res), default=str)[:20000],
                        }
                    )

            if images and vision_enabled:
                messages.append(_image_user_message(images))

        return {
            "ok": True,
            "provider": provider,
            "model": model,
            "response": "Executed requested instructions across devices.",
            "steps": steps_taken,
        }

    # 4. OpenAI-Compatible Chat Completions Endpoint
    @app.post("/v1/chat/completions")
    @app.post("/api/v1/chat/completions")
    async def chat_completions(
        body: ChatCompletionIn,
        req: Request,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
    ):
        """OpenAI-compatible /v1/chat/completions endpoint for LangChain, AutoGen, CrewAI, and custom scripts."""
        actor, role = _resolve_auth(req, x_admin_token, x_session_token)

        # Extract last user message
        last_user_msg = ""
        for m in reversed(body.messages):
            if m.role == "user" and m.content:
                last_user_msg = m.content
                break

        agent_in = AIAgentIn(
            prompt=last_user_msg or "Hello",
            device=body.device,
            api_key=body.api_key,
        )

        agent_result = await run_autonomous_agent(agent_in, req, x_admin_token=x_admin_token, x_session_token=x_session_token)
        if isinstance(agent_result, Response):
            return agent_result

        response_content = agent_result.get("response") or agent_result.get("error") or "No response generated."
        created_time = int(time.time())
        completion_id = f"chatcmpl-{uuid.uuid4().hex[:12]}"

        # Standard OpenAI response format
        return {
            "id": completion_id,
            "object": "chat.completion",
            "created": created_time,
            "model": body.model,
            "choices": [
                {
                    "index": 0,
                    "message": {
                        "role": "assistant",
                        "content": response_content,
                    },
                    "finish_reason": "stop",
                }
            ],
            "usage": {
                "prompt_tokens": len(last_user_msg.split()) * 2,
                "completion_tokens": len(response_content.split()) * 2,
                "total_tokens": (len(last_user_msg.split()) + len(response_content.split())) * 2,
            },
            "steps": agent_result.get("steps", []),
        }

    # 5. OpenAI-Compatible Models Endpoint
    @app.get("/v1/models")
    @app.get("/api/v1/models")
    def list_models():
        """Return available models in OpenAI format."""
        return {
            "object": "list",
            "data": [
                {"id": "ai-bridge-agent", "object": "model", "owned_by": "ai-bridge"},
                {"id": "ai-bridge-fleet", "object": "model", "owned_by": "ai-bridge"},
                {"id": "gpt-4o", "object": "model", "owned_by": "openai"},
                {"id": "claude-3-5-sonnet", "object": "model", "owned_by": "anthropic"},
            ],
        }

    # 6. Fleet AI Status & Capabilities Endpoint
    @app.get("/api/ai/devices")
    def get_ai_fleet(
        req: Request,
        tenant: str | None = None,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
    ):
        """Get summary of online devices, OS types, and AI control capabilities."""
        _resolve_auth(req, x_admin_token, x_session_token)
        if resolve_tenant is not None:
            tenant = resolve_tenant(tenant, req)
        devices = conn.execute("SELECT id, name, hostname, os, status, last_seen, policy_json FROM devices WHERE tenant=? AND revoked=0", (tenant,)).fetchall()

        out = []
        for d in devices:
            os_str = (d["os"] or "").lower()
            is_win = "win" in os_str
            is_linux = "linux" in os_str

            out.append(
                {
                    "id": d["id"],
                    "name": d["name"],
                    "hostname": d["hostname"],
                    "os": d["os"],
                    "status": d["status"],
                    "capabilities": {
                        "desktop_gui": is_win,
                        "screenshot": is_win,
                        "mouse_keyboard": is_win,
                        "shell_execution": True,
                        "docker": is_linux,
                        "package_management": True,
                    },
                    "last_seen": d["last_seen"],
                }
            )

        return {"ok": True, "tenant": tenant, "count": len(out), "devices": out}

    # 7. AI Provider Settings & API Keys Management
    @app.get("/api/settings/ai")
    def get_ai_settings(
        req: Request,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
    ):
        """Return configured AI providers, models, and masked API keys."""
        _resolve_auth(req, x_admin_token, x_session_token)
        providers = ["openai", "anthropic", "gemini", "groq", "deepseek", "custom"]
        configured = {}
        masked = {}
        for p in providers:
            row = conn.execute("SELECT value FROM settings WHERE key=?", (f"ai_{p}_key",)).fetchone()
            val = str(row["value"]).strip() if row and row["value"] else ""
            if not val:
                val = os.environ.get(f"AI_BRIDGE_{p.upper()}_API_KEY") or os.environ.get(f"{p.upper()}_API_KEY", "")
            configured[p] = bool(val)
            if val:
                masked[p] = mask_key(val)

        custom_url_row = conn.execute("SELECT value FROM settings WHERE key='ai_custom_base_url'").fetchone()
        custom_base_url = str(custom_url_row["value"]).strip() if custom_url_row and custom_url_row["value"] else ""
        if not custom_base_url:
            custom_base_url = os.environ.get("AI_BRIDGE_CUSTOM_BASE_URL", "")

        custom_model_row = conn.execute("SELECT value FROM settings WHERE key='ai_custom_model'").fetchone()
        custom_model = str(custom_model_row["value"]).strip() if custom_model_row and custom_model_row["value"] else ""

        if custom_base_url:
            configured["custom"] = True

        def_p = conn.execute("SELECT value FROM settings WHERE key='ai_default_provider'").fetchone()
        def_m = conn.execute("SELECT value FROM settings WHERE key='ai_default_model'").fetchone()

        active_provider = (def_p["value"] if def_p and def_p["value"] else "openai").strip()
        active_model = (def_m["value"] if def_m and def_m["value"] else ("gpt-4o" if active_provider == "openai" else "claude-3-5-sonnet")).strip()

        is_connected = bool(configured.get(active_provider) or active_provider == "ollama" or (active_provider == "custom" and bool(custom_base_url)))

        return {
            "ok": True,
            "provider": active_provider,
            "model": active_model,
            "keys_configured": configured,
            "masked_keys": masked,
            "custom_base_url": custom_base_url,
            "custom_model": custom_model,
            "is_connected": is_connected,
        }

    @app.post("/api/settings/ai")
    def update_ai_settings(
        body: AISettingsIn,
        req: Request,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
    ):
        """Save, test, or clear AI API keys for a provider."""
        actor, role = _resolve_auth(req, x_admin_token, x_session_token)
        require_role("admin", x_admin_token, x_session_token, req.headers.get("authorization"))
        p = body.provider.lower().strip()
        m = (body.model or "").strip()
        base_u = _normalize_custom_base_url(body.base_url) if p == "custom" else (body.base_url or "").strip()

        def _upsert_setting(k: str, v: str) -> None:
            conn.execute(
                "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
                (k, v),
            )

        if body.clear:
            conn.execute("DELETE FROM settings WHERE key=?", (f"ai_{p}_key",))
            if p == "custom":
                conn.execute("DELETE FROM settings WHERE key='ai_custom_base_url'")
                conn.execute("DELETE FROM settings WHERE key='ai_custom_model'")
            conn.commit()
            audit(actor, "", f"clear_ai_key_{p}", {}, "allowed")
            return {"ok": True, "message": f"Cleared settings and API key for {p.capitalize()}."}

        key = (body.api_key or "").strip()
        if not key:
            existing_key = conn.execute("SELECT value FROM settings WHERE key=?", (f"ai_{p}_key",)).fetchone()
            if existing_key and existing_key["value"]:
                key = str(existing_key["value"]).strip()

        if p not in ("ollama", "custom") and not key:
            raise HTTPException(status_code=400, detail="API key is required.")
        if p == "custom" and not base_u:
            existing_url = conn.execute("SELECT value FROM settings WHERE key='ai_custom_base_url'").fetchone()
            if not existing_url or not existing_url["value"]:
                raise HTTPException(status_code=400, detail="Base URL is required for custom AI provider (e.g. https://openrouter.ai/api/v1).")
            base_u = _normalize_custom_base_url(str(existing_url["value"]))

        if body.test_connection:
            valid, msg = validate_llm_key(p, key, base_url=base_u, model=m)
            if not valid:
                raise HTTPException(status_code=400, detail=msg)

        try:
            if key:
                _upsert_setting(f"ai_{p}_key", key)
            if p == "custom" and base_u:
                _upsert_setting("ai_custom_base_url", base_u)
                if m:
                    _upsert_setting("ai_custom_model", m)

            _upsert_setting("ai_default_provider", p)
            if m:
                _upsert_setting("ai_default_model", m)
            conn.commit()
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Could not persist AI provider settings: {exc}") from exc

        audit(actor, "", f"set_ai_key_{p}", {"model": m, "base_url": base_u}, "allowed")
        return {
            "ok": True,
            "message": f"Successfully connected to {p.capitalize()}!",
            "provider": p,
            "model": m or ("gpt-4o" if p == "openai" else "claude-3-5-sonnet" if p == "anthropic" else "gemini-1.5-pro"),
            "base_url": base_u if p == "custom" else None,
            "masked_key": mask_key(key) if key else "",
        }

    # 8. Conversational Dashboard AI Copilot
    @app.post("/api/ai/chat")
    async def ai_chat(
        body: AIChatIn,
        req: Request,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
    ):
        """Conversational AI Copilot for the Dashboard with fleet awareness,
        tool calling, and live screenshot attachments."""
        actor, role = _resolve_auth(req, x_admin_token, x_session_token)
        if resolve_tenant is not None:
            body = body.model_copy(update={"tenant": resolve_tenant(body.tenant, req)})

        last_prompt = ""
        for m in reversed(body.messages):
            if m.role == "user" and m.content:
                last_prompt = m.content
                break
        if not last_prompt:
            return {"ok": True, "message": {"role": "assistant", "content": "How can I help you manage your computer fleet?"}}

        chat_prov = (body.provider or "").lower().strip()
        if not chat_prov or chat_prov == "auto":
            def_p = conn.execute("SELECT value FROM settings WHERE key='ai_default_provider'").fetchone()
            chat_prov = (def_p["value"] if def_p and def_p["value"] else "openai").lower().strip()

        chat_mod = (body.model or "").strip()
        if not chat_mod:
            if chat_prov == "custom":
                custom_m = conn.execute("SELECT value FROM settings WHERE key='ai_custom_model'").fetchone()
                if custom_m and custom_m["value"]:
                    chat_mod = str(custom_m["value"]).strip()
            if not chat_mod:
                def_m = conn.execute("SELECT value FROM settings WHERE key='ai_default_model'").fetchone()
                if def_m and def_m["value"]:
                    chat_mod = str(def_m["value"]).strip()

        agent_in = AIAgentIn(
            prompt=last_prompt,
            device=body.device,
            provider=chat_prov,
            model=chat_mod or None,
            api_key=body.api_key,
            base_url=body.base_url,
            tenant=body.tenant,
        )

        agent_res = await run_autonomous_agent(agent_in, req, x_admin_token=x_admin_token, x_session_token=x_session_token)
        if isinstance(agent_res, Response):
            return agent_res

        # Check if any step captured a screenshot (local or remote device result).
        screenshot_b64 = agent_res.get("screenshot")
        screenshot_mime = agent_res.get("screenshot_mime") or "image/jpeg"
        steps = agent_res.get("steps", [])
        if not screenshot_b64:
            for st in steps:
                image = _extract_image(st.get("result"))
                if image:
                    screenshot_b64, screenshot_mime = image[0], image[1]
                    break

        resp_text = agent_res.get("response") or agent_res.get("error") or "Operation complete."

        return {
            "ok": True,
            "message": {
                "role": "assistant",
                "content": resp_text,
                "screenshot": screenshot_b64,
            },
            "steps": steps,
            "screenshot": screenshot_b64,
            "screenshot_mime": screenshot_mime,
            "provider": agent_res.get("provider"),
            "model": agent_res.get("model"),
        }

    @app.post("/api/ai/chat/stream")
    async def ai_chat_stream(
        body: AIChatIn,
        req: Request,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
    ):
        """SSE streaming variant of /api/ai/chat emitting live tool progress and final response."""
        _resolve_auth(req, x_admin_token, x_session_token)
        if resolve_tenant is not None:
            body = body.model_copy(update={"tenant": resolve_tenant(body.tenant, req)})

        history_lines = []
        last_user = ""
        for m in body.messages:
            role_label = m.role if hasattr(m, "role") else m.get("role", "user")
            content = m.content if hasattr(m, "content") else m.get("content", "")
            if isinstance(content, list):
                content = " ".join(p.get("text", "") for p in content if isinstance(p, dict) and p.get("type") == "text")
            if role_label == "user":
                last_user = str(content)
            history_lines.append(f"{role_label.upper()}: {content}")

        combined_prompt = "\n".join(history_lines[-10:]) if len(history_lines) > 1 else (last_user or "Hello")
        agent_in = AIAgentIn(
            prompt=combined_prompt,
            provider=body.provider,
            model=body.model,
            api_key=body.api_key,
            base_url=body.base_url,
            device=body.device,
            tenant=body.tenant,
        )

        queue: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()

        def _emit(ev: dict[str, Any]) -> None:
            queue.put_nowait(ev)

        async def _worker() -> None:
            try:
                agent_res = await _run_autonomous_agent_impl(agent_in, req, x_admin_token=x_admin_token, x_session_token=x_session_token, on_event=_emit)
                if isinstance(agent_res, Response):
                    try:
                        err_payload = json.loads(agent_res.body.decode("utf-8"))
                    except Exception:
                        err_payload = {"detail": "Agent error"}
                    queue.put_nowait({"type": "error", "error": err_payload.get("detail") or err_payload.get("error") or "Agent error"})
                    return

                screenshot_b64 = agent_res.get("screenshot")
                screenshot_mime = agent_res.get("screenshot_mime") or "image/jpeg"
                steps = agent_res.get("steps", [])
                if not screenshot_b64:
                    for st in steps:
                        image = _extract_image(st.get("result"))
                        if image:
                            screenshot_b64, screenshot_mime = image[0], image[1]
                            break
                resp_text = agent_res.get("response") or agent_res.get("error") or "Operation complete."
                queue.put_nowait(
                    {
                        "type": "done",
                        "ok": True,
                        "message": {"role": "assistant", "content": resp_text, "screenshot": screenshot_b64},
                        "steps": steps,
                        "screenshot": screenshot_b64,
                        "screenshot_mime": screenshot_mime,
                        "provider": agent_res.get("provider"),
                        "model": agent_res.get("model"),
                    }
                )
            except Exception as exc:
                queue.put_nowait({"type": "error", "error": str(exc)})
            finally:
                queue.put_nowait(None)

        async def _event_gen():
            task = asyncio.create_task(_worker())
            try:
                while True:
                    ev = await queue.get()
                    if ev is None:
                        break
                    yield f"data: {json.dumps(ev, default=str)}\n\n"
            finally:
                if not task.done():
                    task.cancel()

        return StreamingResponse(_event_gen(), media_type="text/event-stream")
