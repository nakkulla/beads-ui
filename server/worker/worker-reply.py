"""Relay a verified Discord choice only to its original steerable dialog."""
import json
import sys
from pathlib import Path


def reply(data):
    root = (Path.home() / ".local/share/session-hub/current").resolve(strict=True)
    sys.path.insert(0, str(root))
    from shell.lib.session_hub import api_v1

    if root not in Path(api_v1.__file__).resolve().parents:
        return False
    caps = api_v1.capabilities()
    if caps["protocol"] != 1 or caps["release"] != data["release"]:
        return False
    owner = api_v1.owner_connection()
    sid = data["session_id"]
    shown = owner.state(sid)
    pending = shown.get("pending") or {}
    questions = pending.get("questions") or []
    if (shown.get("control") != "steerable" or not shown.get("alive")
            or shown.get("pane_id") != data["pane_id"] or shown.get("session_id") != sid
            or shown.get("generation") != data["generation"] or shown.get("dialog") != "question"
            or pending.get("tool_use_id") != data["call_id"] or len(questions) != 1
            or pending.get("question_state", "open") != data["question_state"]):
        return False
    options = [item.get("label") for item in questions[0].get("options", [])]
    if options.count(data["choice"]) != 1:
        return False
    request = None
    if shown.get("runtime") == "codex":
        if data["call_id"] == data["key"]:
            request = dict(delivery_id=data["event_id"], message_id=int(data["message_id"]),
                           thread_id=int(data["thread_id"]), question_state=data["question_state"])
        elif data["question_state"] == "open":
            request = dict(generation=data["generation"], option_labels=options)
        else:
            return False
    elif data["question_state"] != "open":
        return False
    try:
        result = owner.answer(sid, [data["choice"]], tool_use=data["call_id"],
                              request=request, expect_dialog="question", allow_lasting=False)
    except api_v1.HubError as exc:
        if exc.code in ("answer_target_changed", "answer_not_offered", "observe_only",
                        "user_typing", "already_answered", "no_dialog"):
            return False
        raise
    if (result.get("session_id") == sid and result.get("dialog") == "question"
            and result.get("tool_use_id") == data["call_id"] and result.get("answered") is True):
        return True
    return None


if __name__ == "__main__":
    print(json.dumps(dict(accepted=reply(json.load(sys.stdin)))))
