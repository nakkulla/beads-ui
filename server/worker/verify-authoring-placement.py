"""Apply the installed placement owner's predicate to Worker-owned evidence."""

import json
import os
import sys


def verify(request):
    from workflow_predicates import spec_review_sha
    from worker_placement import (
        AUTHORING_DECISION_KEY,
        PredicateUndecidable,
        Repo,
        Runner,
        authoring_decision,
        authoring_v1_placement,
        placement_bead,
        shared_prerequisite_blocks,
        source_metadata_dict,
    )

    root = request["root"]
    opening = request["opening"]
    members = request["members"]
    placed = request["placed"]
    continuing = request["continuing"]
    bead_cache, sql_cache = {}, {}

    def read_bead(bead_id):
        bead = placement_bead(bead_id, root, bead_cache, os.environ)
        if bead.get("id") != bead_id:
            raise PredicateUndecidable("bd show returned a different bead")
        return bead

    target = read_bead(opening["target"])
    metadata = source_metadata_dict(target)
    # Shared placements are checked natively against the source. A race cannot
    # turn this legacy call into a second, independently installed validator.
    if any(key in metadata for key in ("shared_spec", "shared_registration", "shared_source", "shared_result")):
        return None
    decision = authoring_decision(metadata)
    if continuing:
        # Earlier plan members may already have left the queue. The stored
        # seat is proof of the prefix check at placement time.
        ordered = [row["id"] for row in decision["members"]]
        new_members, request_ids, placed = ordered, ordered, []
        if any(member not in ordered for member in members):
            return None
    else:
        new_members = [member for member in members if member not in placed]
        request_ids = members
        if not new_members:
            return None

    proof = authoring_v1_placement(
        opening, opening["session"], root, new_members, request_ids, placed, read_bead,
        lambda source, target: shared_prerequisite_blocks(source, target, root, sql_cache, os.environ),
    )
    if proof is None:
        return None

    route = decision["route"]
    if route == "quick_fix":
        return proof

    repo = Repo(Runner(), root)
    base = request["base"] or repo.base_ref()
    spec_path = target.get("spec_id")
    spec_sha = spec_review_sha(metadata)

    def same_blob(path, sha):
        if not isinstance(path, str) or not path.strip() or not sha:
            return False
        read = [repo.git(["rev-parse", "--verify", rev + ":" + path.strip()]) for rev in (base, sha)]
        return read[0][0] == 0 and read[0] == read[1] and repo.contained_in_base(sha)

    if not same_blob(spec_path, spec_sha):
        return None
    if route != "full_plan":
        return proof

    plan_path = metadata.get("plan_path")
    if not same_blob(plan_path, proof["artifact"]):
        return None
    for member in members if continuing else new_members:
        bead = read_bead(member)
        member_meta = source_metadata_dict(bead)
        if bead.get("spec_id") != spec_path or any(
            member_meta.get(key) != metadata.get(key)
            for key in ("route", "spec_review", "plan_review", "plan_path", AUTHORING_DECISION_KEY)
        ):
            return None
    return proof


if __name__ == "__main__":
    # The workflow bundle is deployed independently of this consumer.
    sys.path.insert(0, sys.argv[1])
    print(json.dumps(verify(json.load(sys.stdin))))
