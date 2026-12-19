"""Exercise the installed judge with isolated state and synthetic JEV transport."""
import json
import os
from pathlib import Path
import runpy
import socket
import sys

assert os.environ["HOME"] == os.environ["XDG_STATE_HOME"]
home = Path.home()


def deny(*args, **kwargs):
    raise AssertionError("No network in assignment tests")


socket.socket.connect = deny
socket.getaddrinfo = deny
script, action, scenario = sys.argv[1:]
judge = runpy.run_path(str(Path(script).resolve().with_name("workflow-judge.py")))
config = judge["load_questions"]()
data = json.load(sys.stdin)
assert judge["log_path"]().is_relative_to(home)
role = data["role"]
policy = judge["policy"]
adapter = judge["adapter"]
provider = adapter.ACTIVE_PROVIDER
model = adapter.provider_spec(provider)["model"]
questions = policy.questions(role, config)
digests = judge["wire_digests"](judge["delegation_wire"](dict(questions=questions)))
approved = {}
if scenario != "unverified":
    for axis, name in config["delegation"]["axes"].items():
        approved[axis] = dict(policy.binding(role, config, provider, model, digests[name]),
                              approved=True, minimum=0.9, violations=0,
                              samples={key: 10 for key in questions[name]["criteria"]})
if scenario != "installed":
    config["policy"]["providers"][provider]["assignment"] = {role: approved}
if action == "capabilities":
    print(json.dumps(policy.controller_grade_capabilities(config, judge["load_implementation_defaults"]())))
    sys.exit(0)


def send(payload, _):
    state = json.loads(payload["state"])
    assert set(state) <= set(policy.contract()["assignment"]["request"]["summary"])
    with (home / "sends").open("a", encoding="utf-8") as stream:
        print(role, file=stream)
    if scenario == "timeout" or scenario == "installed" and role == "controller":
        raise TimeoutError()
    answers = {}
    for name, question in payload["questions"].items():
        level = "deep" if role == "controller" else "standard"
        choice = {"delegation_runtime": "cross_cutting", "delegation_tier": level,
                  "delegation_effort": "xhigh"}[name]
        answers[name] = dict(type="choice", choice=choice,
                             probabilities={key: float(key == choice) for key in question["criteria"]},
                             confidence=0.6 if name == "delegation_effort" else 0.98)
    return dict(answers=answers, model=model)


print(json.dumps(judge["assignment"](data, action=action, config=config, transport=send)))
