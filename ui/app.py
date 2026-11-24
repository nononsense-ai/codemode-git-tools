import requests
import streamlit as st

# The worker started by `npm run dev`.
BASE = "http://localhost:5173"

st.title("Codemode demo")

# Streamlit reruns this whole script on every interaction, so anything that
# must survive a click lives in session_state.
if "history" not in st.session_state:
    st.session_state.history = []
if "pending" not in st.session_state:
    st.session_state.pending = []

for role, text in st.session_state.history:
    st.chat_message(role).write(text)

if prompt := st.chat_input("Ask something"):
    st.session_state.history.append(("user", prompt))
    st.chat_message("user").write(prompt)

    # Generous timeout: the model can take several steps before it answers.
    r = requests.post(f"{BASE}/chat", json={"message": prompt}, timeout=180)
    data = r.json()

    with st.chat_message("assistant"):
        if r.ok:
            st.write(data["text"])
            with st.expander("What the model did"):
                st.json(data["steps"])
            st.session_state.history.append(("assistant", data["text"]))
            # Add this run's actions to the list; don't replace it, or an
            # earlier action still waiting for approval loses its buttons.
            known = {(p["executionId"], p["seq"]) for p in st.session_state.pending}
            st.session_state.pending += [
                p for p in data["pending"] if (p["executionId"], p["seq"]) not in known
            ]
        else:
            st.write(data["error"])
            st.session_state.history.append(("assistant", data["error"]))


# Removes one execution from the pending list, optionally adding new actions
# (when an approved run pauses again on another gated call).
def drop_execution(execution_id, extra=()):
    st.session_state.pending = [
        p for p in st.session_state.pending if p["executionId"] != execution_id
    ] + list(extra)


# A rerun wipes anything drawn this pass, so park the message in session_state
# and show it after st.rerun().
def flash(kind, message, detail=None):
    st.session_state.flash = (kind, message, detail)


if "flash" in st.session_state:
    kind, message, detail = st.session_state.pop("flash")
    getattr(st, kind)(message)
    if detail is not None:
        with st.expander("Details"):
            st.json(detail)

# One block per paused action, each with its own Approve and Reject buttons.
for action in st.session_state.pending:
    st.warning(f"Waiting for approval: {action['connector']}.{action['method']}")
    st.json(action["args"])
    key = f"{action['executionId']}-{action['seq']}"
    approve_col, reject_col = st.columns(2)

    if approve_col.button("Approve", key=f"approve-{key}"):
        res = requests.post(
            f"{BASE}/approve",
            json={"executionId": action["executionId"]},
            timeout=180,
        )
        result = res.json()
        status = result.get("status")
        if not res.ok or status == "error":
            flash("error", "Approve failed.", result)
        elif status == "paused":
            # The approved call ran, then the code reached another gated call.
            drop_execution(action["executionId"], result.get("pending", []))
            flash("info", "Approved; the run paused on another action.", result)
        else:
            drop_execution(action["executionId"])
            flash("success", "Approved and completed.", result.get("result", result))
            st.session_state.history.append(
                ("assistant", f"Approved {action['connector']}.{action['method']}.")
            )
        # Redraw now so the buttons for this action disappear.
        st.rerun()

    if reject_col.button("Reject", key=f"reject-{key}"):
        res = requests.post(
            f"{BASE}/reject",
            json={"executionId": action["executionId"], "seq": action["seq"]},
            timeout=60,
        )
        result = res.json()
        if res.ok and result.get("status") == "rejected":
            drop_execution(action["executionId"])
            flash("success", "Rejected.")
        else:
            flash(
                "error",
                "Action was no longer pending; it may already have run.",
                result,
            )
        st.rerun()
