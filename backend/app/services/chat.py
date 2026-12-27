"""Build officer answers from one server-side snapshot, never from model prose."""

from decimal import Decimal

from app.core.clause_constants import AMENDMENT
from app.core.gemini_constants import CATEGORIES
from app.schemas.claim import Extraction
from app.schemas.policy import Policy
from app.services.rules import m7
from app.services.rules.engine import adjudicate
from app.services.wordings import registry


def rupees(value):
    if value is None:
        return "unavailable"
    return "₹" + format(Decimal(str(value)), ",.2f").removesuffix(".00")


def outside_estimate(result, report):
    """Use the same rule inputs without persisting a network change."""
    claim = Extraction.model_validate(result["extraction"])
    policy = Policy.model_validate(result["policy"])
    if not claim.admission_date:
        return "The admission date is required to check the endorsement."
    if claim.admission_date < m7.EFFECTIVE:
        return (
            "The non-network endorsement does not apply to admissions before 1 January 2027. "
            f"Provisional payable remains {rupees(report['adjudication'].get('payable_amount'))}."
        )
    estimate = adjudicate(claim, policy, report, network=False)
    if "copay_rate" not in estimate:
        return "The policy plan is unavailable."
    rate = Decimal(estimate["copay_rate"])
    return (
        f"Non-network estimate at {rate:.0%} combined co-pay: "
        f"{rupees(estimate['payable_amount'])} ({estimate['decision']}). The claim is unchanged."
    )


def policy_sources(ruling, keys, endorsement):
    sources = []
    if keys:
        try:
            clauses = registry(ruling.get("plan"), ruling.get("wording_sha256"))
        except (OSError, ValueError):
            clauses = {}
        for key in sorted(keys):
            if key in clauses:
                sources.append(dict(title=f"{ruling['plan']} · §{key} · p. 1", text=clauses[key]))
    if endorsement and ruling.get("version") == m7.VERSION:
        for key in endorsement:
            sources.append(dict(title=f"M7 · {key}", text=AMENDMENT[key]))
    return sources


def answer(item, report, topics):
    result = item["result"]
    ruling = report.get("adjudication") or {}
    fields = report.get("reconciliation", {}).get("fields", {})
    messages, sources, clauses, amendment = [], [], set(), []
    lines = ruling.get("lines", [])

    def cite(page, title, field, value, description=None):
        if page and 1 <= page <= len(item["pages"]):
            source = dict(page=page, title=title, field=field, value=value, description=description)
            if source not in sources:
                sources.append(source)

    def field(name, show=True):
        data = fields.get(name) or {}
        value = data.get("value")
        if value is None:
            return
        title = name.replace("_", " ").capitalize()
        cite(data.get("page"), title, name, value)
        if show:
            messages.append(f"{title}: {rupees(value) if name == 'total_billed' else value}.")

    for topic in topics:
        if topic == "summary" and ruling:
            messages.append(
                f"Recommendation: {ruling['decision']} · {rupees(ruling.get('payable_amount'))} provisional. {ruling.get('reason', '')}"
            )
            field("diagnosis")
            field("total_billed")
            if item.get("final_decision"):
                messages.append(
                    f"Officer decision: {item['final_decision']} · {rupees(item['final_payable_amount'])}."
                )
            elif result.get("review", {}).get("action") == "request_evidence":
                messages.append("The officer requested more evidence.")
        elif topic in ("deductions", "policy", *CATEGORIES):
            selected = [
                line
                for line in lines
                if topic == "policy"
                or (topic == "deductions" and Decimal(line["deduction"]) > 0)
                or line["category"] == topic
            ]
            if topic == "deductions" and lines:
                total = sum(Decimal(line["deduction"]) for line in lines)
                messages.append(
                    f"Itemized deductions total {rupees(total)}. Provisional payable: {rupees(ruling.get('payable_amount'))}."
                )
                field("total_billed", False)
            for row in selected:
                reasons = row["reasons"]
                clauses.update(reason.split()[0] for reason in reasons if reason)
                if topic != "policy":
                    messages.append(
                        f"{row['description']} · {rupees(row['billed'])} billed, {rupees(row['deduction'])} deducted, {rupees(row['payable'])} payable. {' · '.join(reasons)}"
                    )
                    cite(
                        row["page"], row["description"], "charge", row["billed"], row["description"]
                    )
            if topic == "policy" and ruling:
                messages.append(
                    f"Applied rules for {ruling.get('plan', 'unknown')} · {ruling['claim_type']}."
                )
                clauses.update(x.split()[0] for x in ruling.get("review", []) if x)
                if ruling["claim_type"] == "daycare":
                    amendment.append("1")
                field("admission_date", False)
            if ruling.get("network") is False and (selected or topic == "policy"):
                amendment.extend(["2", "cap"])
        elif topic == "alerts":
            flags = report.get("fraud_flags", [])
            messages.append(
                "Flags: " + ", ".join(f.replace("_", " ") for f in flags) + "."
                if flags
                else "No automated fraud flags recorded."
            )
            if flags:
                clauses.add("7.4")
                for key in (
                    "patient_name",
                    "age",
                    "admission_date",
                    "discharge_date",
                    "total_billed",
                ):
                    for evidence in fields.get(key, {}).get("evidence", []):
                        cite(evidence["page"], key.replace("_", " "), key, evidence["value"])
                for duplicate in result.get("duplicate_bills", []):
                    cite(duplicate["page"], "Duplicate bill", "bill_number", None)
            if "total_mismatch" in flags:
                field("total_billed")
                messages.append(f"Bill items add to {rupees(report.get('line_total'))}.")
            messages.extend(ruling.get("review", []))
        elif topic == "stay":
            field("admission_date")
            field("discharge_date")
            if ruling:
                messages.append("Claim type: " + ruling["claim_type"] + ".")
                if ruling["claim_type"] == "daycare":
                    amendment.append("1")
        elif topic in ("network", "outside") and "copay_rate" in ruling:
            field("hospital_name", False)
            field("admission_date", False)
            network = {True: "In network", False: "Out of network", None: "Network unknown"}[
                ruling.get("network")
            ]
            messages.append(f"{network}. Current co-pay: {Decimal(ruling['copay_rate']):.0%}.")
            clauses.add("6.1")
            amendment.extend(["2", "cap"])
            if topic == "outside":
                messages.append(outside_estimate(result, report))
        elif topic == "hindi":
            for page in result.get("extraction", {}).get("pages", []):
                note = page.get("hindi")
                if note and not page.get("duplicate_of"):
                    messages.append(
                        f"Page {page['page_number']} · {note.get('original') or 'Unreadable'}\nMachine translation: {note.get('english') or 'Unavailable'}"
                    )
                    cite(page["page_number"], "Hindi", "hindi", None)
        elif topic in fields:
            field(topic)

    references = policy_sources(ruling, clauses, dict.fromkeys(amendment))
    if clauses and not any("§" in citation["title"] for citation in references):
        messages.append("Verified policy text is unavailable for this answer.")
    if not messages:
        messages.append(
            "I couldn't verify that from this claim. Ask about a documented field, deduction, policy clause or alert."
        )
    return dict(
        topics=topics,
        answer="\n\n".join(dict.fromkeys(messages)),
        sources=sources,
        clauses=references,
    )
