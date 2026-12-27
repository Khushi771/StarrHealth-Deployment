// Deterministic adjudication and policy references.

export const RULES_VERSION_2026 = "starr-2026";
export const RULES_VERSION = "starr-2027-01";

export const PLANS = {
  FAMILY: {
    sha256: "1baf9d448160f68441b734b81f5ee22277abe59d14b857eec0269106755f7c75",
    room: 6000,
    icu: 12000,
    cataract: 35000,
    copay: 0,
    relative: false,
    annualLimit: 500000,
    filename: "Starr_Family_Floater_Policy_2025.pdf",
  },
  SENIOR: {
    sha256: "e4a4ec066bc165906cb6a313d0861e6636d47dce48e3e6e0d38975649a6832f6",
    room: 5000,
    icu: 10000,
    cataract: 30000,
    copay: 0.2,
    relative: false,
    annualLimit: 300000,
    filename: "Starr_Senior_Care_Policy_2025.pdf",
  },
  SMART: {
    sha256: "18bb2133f007adb06f827a7abf31a8015c75c109ad0ed9d014392ecb0f86c3b9",
    room: 0.01,
    icu: 0.02,
    cataract: 40000,
    copay: 0.1,
    relative: true,
    annualLimit: 500000,
    filename: "Starr_Smart_Senior_Policy_2025.pdf",
  },
};

export const CLAUSE_TEXT = {
  "2.1":
    "Eligible inpatient hospitalization expenses include room rent, nursing, doctor and surgeon fees, OT charges, medicines, implants, consumables, and diagnostics up to the sum insured.",
  "3.1":
    "Expenses for any illness contracted within 30 days of the first policy start date are not payable. This does not apply to accidents.",
  "3.2":
    "Treatment of cataract, inguinal hernia, knee replacement, hysterectomy and kidney stones is payable only after 24 months of continuous coverage from the first policy start date.",
  "4.1":
    "Room rent is capped at the plan daily limit (normal or ICU). When actual room rent exceeds the limit, associated nursing, doctor, surgeon, anaesthetist, and OT charges are deducted proportionately.",
  "4.3":
    "Cataract surgery is subject to the per-eye sub-limit specified in the policy schedule.",
  "5.1":
    "Non-payable items including admission kit, toiletries, attendant charges, documentation charges, gloves, diet charges for attendant, telephone charges, and cosmetic charges are excluded.",
  "5.2":
    "Cosmetic treatment, self-inflicted injury and treatment outside India are excluded.",
  "6.1":
    "Co-pay percentage stated in the policy schedule applies to the admissible claim amount after exclusions, proportionate deductions, and sub-limits.",
  "7.1":
    "Day-care procedures requiring less than 24 hours stay are covered without room-rent capping or proportionate deductions.",
};

export const AMENDMENT_M7 = {
  source: "Starr Health client change request M7",
  "1": "Room-rent capping and its proportionate deduction do not apply to day-care claims (there is no room stay).",
  "2": "A claim from a hospital outside Starr's network carries a 15% co-pay.",
  cap: "never above 30% co-pay in total",
};

const NON_PAYABLE_TERMS = [
  "admission kit",
  "toiletries",
  "attendant charges",
  "documentation charges",
  "gloves",
  "diet charges for attendant",
  "attendant diet",
  "telephone charges",
  "cosmetic charges",
];

const SPECIFIC_WAITING_CONDITIONS = [
  { label: "cataract", pattern: /\b(cataract|phaco(?:emulsification)?)\b/i },
  { label: "inguinal hernia", pattern: /\binguinal\s+hernia\b/i },
  {
    label: "knee replacement",
    pattern: /\b(knee\s+replacement|total\s+knee\s+arthroplasty|tkr)\b/i,
  },
  { label: "hysterectomy", pattern: /\bhysterectomy\b/i },
  {
    label: "kidney stones",
    pattern:
      /\b(kidney\s+stones?|nephrolithiasis|renal\s+calcul\w*|urolithiasis|lithotripsy|eswl)\b/i,
  },
];

const CLAUSE_52_TEXT_PATTERNS = [
  {
    field: "cosmetic_treatment",
    label: "Cosmetic treatment",
    pattern:
      /\b(cosmetic\s+(?:surgery|treatment|procedure)|rhinoplasty|liposuction|botox|blepharoplasty|facelift|breast\s+augmentation)\b/i,
  },
  {
    field: "self_inflicted",
    label: "Self-inflicted injury",
    pattern: /\b(self[- ]inflicted|intentional\s+self[- ]harm|suicide\s+attempt)\b/i,
  },
];

const PRORATED_CATEGORIES = new Set(["nursing", "doctor", "surgeon", "anaesthetist", "ot"]);
const DEDUCTION_ORDER = ["excluded", "prorated", "sub_limit", "copay", "annual_limit"];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function round2(n) {
  return Math.round(n * 100) / 100;
}

function parseIsoDate(raw) {
  if (typeof raw !== "string" || !ISO_DATE.test(raw)) return null;
  const [y, m, d] = raw.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  )
    return null;
  return dt;
}

function addMonthsUtc(dt, months) {
  const y = dt.getUTCFullYear();
  const m = dt.getUTCMonth() + months;
  const d = dt.getUTCDate();
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d, lastDay)));
}

function formatIsoUtc(dt) {
  return dt.toISOString().slice(0, 10);
}

function daysBetweenUtc(start, end) {
  return Math.round((end.getTime() - start.getTime()) / 86_400_000);
}

function getEligibilityFacts(extraction, field) {
  return (extraction.pages || [])
    .flatMap((p) => (p.duplicate_of ? [] : p.eligibility || []))
    .filter(
      (f) =>
        f &&
        f.field === field &&
        f.value != null &&
        String(f.value).trim() !== "",
    );
}

function getBoolFactState(extraction, field) {
  const vals = new Set(
    getEligibilityFacts(extraction, field).map((f) =>
      String(f.value).trim().toLowerCase(),
    ),
  );
  if (vals.has("true") && vals.has("false")) return "conflict";
  if (vals.has("true")) return "true";
  if (vals.has("false")) return "false";
  return null;
}

function matchesUnnegated(text, pattern) {
  const m = pattern.exec(text);
  if (!m) return false;
  const prefix = text.slice(Math.max(0, m.index - 24), m.index).toLowerCase();
  if (/\b(?:no|not|non[- ]?|without|ruled out|denies|negative for)\s*$/.test(prefix))
    return false;
  return true;
}

function evaluateEligibility(extraction, policy) {
  const clinicalText = `${extraction.diagnosis || ""} ${extraction.procedure || ""}`.trim();
  const reviewNotes = [];
  const findings = [];

  // Clause 5.2: Whole-claim treatment exclusions.
  const clause52Facts = [
    { field: "cosmetic_treatment", label: "Cosmetic treatment" },
    { field: "self_inflicted", label: "Self-inflicted injury" },
    { field: "outside_india", label: "Treatment outside India" },
  ];
  for (const { field, label } of clause52Facts) {
    const state = getBoolFactState(extraction, field);
    if (state === "conflict") {
      reviewNotes.push(`Conflicting evidence for ${label.toLowerCase()} (Clause 5.2).`);
      continue;
    }
    if (state === "true") {
      const fact = getEligibilityFacts(extraction, field).find(
        (f) => String(f.value).trim().toLowerCase() === "true",
      );
      return {
        exclusion: {
          clause: "5.2",
          reason: `${label} is excluded under Clause 5.2.`,
          quote: fact?.quote || label,
          observation: `${label} confirmed on source document`,
        },
        reviewNotes,
        findings,
      };
    }
  }
  for (const { field, label, pattern } of CLAUSE_52_TEXT_PATTERNS) {
    if (getBoolFactState(extraction, field) === "false") continue;
    if (matchesUnnegated(clinicalText, pattern)) {
      return {
        exclusion: {
          clause: "5.2",
          reason: `${label} is excluded under Clause 5.2.`,
          quote: clinicalText.slice(0, 120),
          observation: `${label} identified in diagnosis/procedure`,
        },
        reviewNotes,
        findings,
      };
    }
  }

  // Coverage start date: prefer explicit uninterrupted coverage start, else policy inception.
  const continuousFact = getEligibilityFacts(extraction, "continuous_from")[0];
  const continuousStart = parseIsoDate(continuousFact?.value);
  const policyStartRaw = policy.first_policy_start_date ?? policy.inception_date;
  const startDate = continuousStart ?? parseIsoDate(policyStartRaw);
  const startLabel = startDate ? formatIsoUtc(startDate) : null;
  const admissionDate = parseIsoDate(extraction.admission_date);

  if (startDate && admissionDate) {
    // Clause 3.1: 30-day initial waiting period (waived for accidents).
    const accidentState = getBoolFactState(extraction, "accident");
    if (accidentState === "conflict") {
      reviewNotes.push("Conflicting accident evidence for Clause 3.1 waiting period.");
    } else if (accidentState !== "true") {
      const onsetFact = getEligibilityFacts(extraction, "illness_onset")[0];
      const illnessDate = parseIsoDate(onsetFact?.value) ?? admissionDate;
      const elapsedDays = daysBetweenUtc(startDate, illnessDate);
      if (elapsedDays >= 0 && elapsedDays < 30) {
        return {
          exclusion: {
            clause: "3.1",
            reason: `Illness occurred ${elapsedDays} day${elapsedDays === 1 ? "" : "s"} after continuous coverage start (${startLabel}), within the 30-day initial waiting period under Clause 3.1.`,
            quote: onsetFact?.quote || `Coverage start ${startLabel}`,
            observation: `Initial waiting period not completed (${elapsedDays}/30 days)`,
          },
          reviewNotes,
          findings,
        };
      }
    }

    // Clause 3.2: 24-month specific waiting period (applies to inpatient and day-care).
    const matchedCondition = SPECIFIC_WAITING_CONDITIONS.find(({ pattern }) =>
      pattern.test(clinicalText),
    );
    if (matchedCondition) {
      const eligibleDate = addMonthsUtc(startDate, 24);
      if (admissionDate < eligibleDate) {
        const eligibleLabel = formatIsoUtc(eligibleDate);
        return {
          exclusion: {
            clause: "3.2",
            reason: `${matchedCondition.label[0].toUpperCase()}${matchedCondition.label.slice(1)} is within the 24-month specific waiting period from ${startLabel} (eligible from ${eligibleLabel}) under Clause 3.2.`,
            quote: `24-month waiting period from ${startLabel}`,
            observation: `${matchedCondition.label} admitted ${formatIsoUtc(admissionDate)}, before ${eligibleLabel}`,
          },
          reviewNotes,
          findings,
        };
      }
    }
  }

  return { exclusion: null, reviewNotes, findings };
}

export function isNonPayable(line) {
  if (line.category === "non_payable") return true;
  const desc = String(line.description || "").toLowerCase();
  return NON_PAYABLE_TERMS.some((term) => desc.includes(term));
}

export function adjudicateClaim(extraction, policy, network, fraudFlags = []) {
  const planKey = policy.plan || "FAMILY";
  const plan = PLANS[planKey] || PLANS.FAMILY;
  const sumInsured = Number(policy.sum_insured ?? plan.annualLimit);
  const availableAnnual = Number(policy.remaining_annual_limit ?? sumInsured);
  const {admission_date: admissionDate, discharge_date: dischargeDate} = extraction;
  const m7 = Boolean(admissionDate && admissionDate >= "2027-01-01");
  const rulesVersion = m7 ? RULES_VERSION : RULES_VERSION_2026;
  const daycare = extraction.pages?.some(p => p.document_type === "discharge" && /day[ -]care/i.test(p.stay_label || ""));
  const claimType = m7 && (daycare || admissionDate === dischargeDate) ? "daycare" : "inpatient";
  if (!m7) network = true;

  const eligibilityCheck = evaluateEligibility(extraction, policy);
  const wholeClaimExclusion = eligibilityCheck.exclusion;

  const pageWithRoom = extraction.pages?.find((p) => p.daily_room_rent != null);
  const dailyRoomRent = Number(pageWithRoom?.daily_room_rent ?? 0);
  const isICU = /icu|intensive/i.test(String(pageWithRoom?.room_type || ""));
  const dailyLimit = plan.relative
    ? (isICU ? plan.icu : plan.room) * sumInsured
    : isICU
      ? plan.icu
      : plan.room;

  const roomFactor =
    claimType === "daycare" || !dailyRoomRent || dailyRoomRent <= dailyLimit
      ? 1
      : round2(dailyLimit / dailyRoomRent);

  const baseCopay = planKey === "SMART" && (policy.age ?? extraction.age) < 61 ? 0 : plan.copay;
  const networkCopay = network === false ? 0.15 : 0;
  const copayRate = Math.min(0.3, round2(baseCopay + networkCopay));

  const isCataract = /cataract|phaco/i.test(
    `${extraction.diagnosis || ""} ${extraction.procedure || ""}`,
  );
  const eyesFact = extraction.pages
    ?.flatMap((p) => p.eligibility || [])
    .find((f) => f.field === "eyes");
  const eyeCount = Number(eyesFact?.value || 1);
  const cataractCap = isCataract ? plan.cataract * eyeCount : null;

  let cataractUsed = 0;
  let annualUsed = 0;
  const lineClauses = {};
  const usedClauses = new Set(["2.1", "6.1"]);
  if (claimType === "daycare") usedClauses.add("7.1");
  if (wholeClaimExclusion) usedClauses.add(wholeClaimExclusion.clause);
  if (!wholeClaimExclusion && roomFactor < 1) usedClauses.add("4.1");
  if (!wholeClaimExclusion && cataractCap != null) usedClauses.add("4.3");

  const lines = (extraction.lines || []).map((line, i) => {
    const billed = Number(line.amount ?? 0);
    let excluded = 0;
    let prorated = 0;
    let subLimit = 0;
    let copay = 0;
    let annualLimit = 0;
    const reasons = [];
    const clauses = [];

    if (wholeClaimExclusion) {
      excluded = billed;
      reasons.push(wholeClaimExclusion.reason);
      clauses.push(wholeClaimExclusion.clause);
    } else if (isNonPayable(line)) {
      excluded = billed;
      reasons.push("Non-payable item excluded per Clause 5.1.");
      clauses.push("5.1");
      usedClauses.add("5.1");
    } else {
      let admissible = billed;
      clauses.push("2.1");
      if (claimType !== "daycare" && roomFactor < 1) {
        if (line.category === "room_rent" || PRORATED_CATEGORIES.has(line.category)) {
          const capped = round2(admissible * roomFactor);
          prorated = round2(admissible - capped);
          admissible = capped;
          reasons.push(
            line.category === "room_rent"
              ? `Room rent capped at ₹${dailyLimit.toLocaleString("en-IN")}/day (${Math.round(roomFactor * 100)}%).`
              : `Proportionate deduction applied (${Math.round(roomFactor * 100)}%) due to room rent cap.`,
          );
          clauses.push("4.1");
        }
      }

      if (cataractCap != null) {
        const remainingCap = Math.max(0, round2(cataractCap - cataractUsed));
        if (admissible > remainingCap) {
          subLimit = round2(admissible - remainingCap);
          admissible = remainingCap;
          reasons.push(`Cataract per-eye sub-limit of ₹${cataractCap.toLocaleString("en-IN")} applied.`);
          clauses.push("4.3");
        }
        cataractUsed = round2(cataractUsed + admissible);
      }

      if (copayRate > 0 && admissible > 0) {
        copay = round2(admissible * copayRate);
        admissible = round2(admissible - copay);
        reasons.push(
          `Co-pay of ${Math.round(copayRate * 100)}% applied${network === false ? " (includes 15% non-network co-pay, capped at 30%)" : ""}.`,
        );
        clauses.push("6.1");
      }

      const remainingAnnual = Math.max(0, round2(availableAnnual - annualUsed));
      if (admissible > remainingAnnual) {
        annualLimit = round2(admissible - remainingAnnual);
        admissible = remainingAnnual;
        reasons.push("Annual sum insured limit reached.");
      }
      annualUsed = round2(annualUsed + admissible);

      if (!reasons.length) {
        reasons.push(
          claimType === "daycare"
            ? "Admissible day-care expense. Room-rent cap waived under M7."
            : "Admissible inpatient expense within policy limits.",
        );
      }
    }

    lineClauses[`line:${i + 1}`] = [...new Set(clauses)];
    const payable = round2(Math.max(0, billed - excluded - prorated - subLimit - copay - annualLimit));
    const deduction = round2(billed - payable);
    return {
      page: line.page || 1,
      description: line.description,
      category: line.category || "other",
      billed: billed.toFixed(2),
      excluded: excluded.toFixed(2),
      prorated: prorated.toFixed(2),
      sub_limit: subLimit.toFixed(2),
      copay: copay.toFixed(2),
      annual_limit: annualLimit.toFixed(2),
      deduction: deduction.toFixed(2),
      payable: payable.toFixed(2),
      reasons,
    };
  });

  const totalPayable = round2(lines.reduce((s, l) => s + Number(l.payable), 0));
  const totalBilled = Number(extraction.total_billed ?? 0);
  const lineTotal = round2(lines.reduce((s, l) => s + Number(l.billed), 0));
  const review = [...eligibilityCheck.reviewNotes];
  if (network == null && !wholeClaimExclusion)
    review.push("Confirm hospital network status before payment.");
  if (fraudFlags.length > 0) review.push("Investigate recorded fraud signals.");
  if (Math.abs(totalBilled - lineTotal) > 1)
    review.push("Verify mismatch between printed bill and line items.");

  let decision = "approve";
  let reason = `${claimType} — All billed items are admissible within policy limits.`;
  if (eligibilityCheck.reviewNotes.length > 0) {
    decision = "query";
    reason = `${claimType} — ${eligibilityCheck.reviewNotes.join(" ")}`;
  } else if (network == null && !wholeClaimExclusion) {
    decision = "query";
    reason = `${claimType} — Hospital network status is unknown. Confirm in-network or out-of-network status to finalize co-pay.`;
  } else if (fraudFlags.length > 0) {
    decision = "query";
    reason = `${claimType} — Claim flagged for manual investigation prior to approval.`;
  } else if (wholeClaimExclusion) {
    decision = "reject";
    reason = `${claimType} — ${wholeClaimExclusion.reason}`;
  } else if (totalPayable === 0 && lineTotal > 0) {
    decision = "reject";
    reason = `${claimType} — No payable amount remains after exclusions and policy limits.`;
  } else if (totalPayable < lineTotal) {
    decision = "partial";
    reason = `${claimType} — Provisional payable amount after ${
      [
        lines.some((l) => Number(l.excluded) > 0) && "exclusions",
        lines.some((l) => Number(l.prorated) > 0) && "room-rent proration",
        lines.some((l) => Number(l.sub_limit) > 0) && "sub-limits",
        lines.some((l) => Number(l.copay) > 0) && `${Math.round(copayRate * 100)}% co-pay`,
      ]
        .filter(Boolean)
        .join(", ")
    }.`;
  }

  const assumptions = [];
  if (claimType === "daycare") {
    assumptions.push("Day-care classification waives room-rent cap and proportionate deductions (M7).");
  }
  if (network === false) {
    assumptions.push("Hospital treated as out-of-network (+15% co-pay, total capped at 30%).");
  }
  if (network == null && !wholeClaimExclusion) {
    assumptions.push("Network status pending confirmation against Starr hospital directory.");
  }

  const clauses = {};
  for (const id of usedClauses) {
    if (CLAUSE_TEXT[id]) clauses[id] = CLAUSE_TEXT[id];
  }

  const findings = wholeClaimExclusion
    ? [
        {
          source_page: 1,
          observation: wholeClaimExclusion.observation,
          status: "verified",
          clause: wholeClaimExclusion.clause,
          quote: wholeClaimExclusion.quote,
          interpretation: wholeClaimExclusion.reason,
        },
      ]
    : lines
        .filter((l) => Number(l.excluded) > 0)
        .slice(0, 2)
        .map((l) => ({
          source_page: l.page,
          observation: `${l.description} (₹${Number(l.billed).toLocaleString("en-IN")})`,
          status: "verified",
          clause: "5.1",
          quote: "Non-payable items",
          interpretation: "Potential non-payable item excluded from admissibility.",
        }));

  return {
    lineTotal: lineTotal.toFixed(2),
    adjudication: {
      version: rulesVersion,
      plan: planKey,
      claim_type: claimType,
      network,
      decision,
      payable_amount: network == null && !wholeClaimExclusion ? null : totalPayable.toFixed(2),
      reason,
      room_factor: roomFactor.toFixed(4),
      base_copay_rate: baseCopay.toFixed(2),
      copay_rate: copayRate.toFixed(2),
      deduction_order: DEDUCTION_ORDER,
      review,
      assumptions,
      lines,
      wording_sha256: plan.sha256,
    },
    policy_evidence: {
      status: "verified",
      filename: plan.filename,
      page: 1,
      wording_sha256: plan.sha256,
      rules_version: rulesVersion,
      clauses,
      line_clauses: lineClauses,
      amendment: m7 ? AMENDMENT_M7 : null,
      findings,
      requires_review: eligibilityCheck.reviewNotes.length > 0,
    },
  };
}
