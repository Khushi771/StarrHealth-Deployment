// In-memory rules engine, SVG scan generator, OCR word-box map, and seeded synthetic claims
// faithful to Starr Health's backend schemas (starr-2027-01 / M7 amendment).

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
  "3.2":
    "A waiting period of 24 months applies to cataract, inguinal hernia, knee replacement, hysterectomy, and kidney stones from policy inception.",
  "4.1":
    "Room rent is capped at the plan daily limit (normal or ICU). When actual room rent exceeds the limit, associated nursing, doctor, surgeon, anaesthetist, and OT charges are deducted proportionately.",
  "4.3":
    "Cataract surgery is subject to the per-eye sub-limit specified in the policy schedule.",
  "5.1":
    "Non-payable items including admission kit, toiletries, attendant charges, documentation charges, gloves, diet charges for attendant, telephone charges, and cosmetic charges are excluded.",
  "5.2":
    "Cosmetic treatment, self-inflicted injury, and treatment outside India are excluded unless specifically endorsed.",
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

const PRORATED_CATEGORIES = new Set(["nursing", "doctor", "surgeon", "anaesthetist", "ot"]);
const DEDUCTION_ORDER = ["excluded", "prorated", "sub_limit", "copay", "annual_limit"];

function round2(n) {
  return Math.round(n * 100) / 100;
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
  const stayHours = Number(
    extraction.pages
      ?.flatMap((p) => p.eligibility || [])
      .find((f) => f.field === "stay_hours")?.value ?? 0,
  );
  const admissionDate = extraction.admission_date;
  const dischargeDate = extraction.discharge_date;
  let claimType = "inpatient";
  if (
    extraction.pages?.some((p) => /day.?care/i.test(String(p.stay_label || ""))) ||
    (stayHours > 0 && stayHours < 24) ||
    (admissionDate && dischargeDate && admissionDate === dischargeDate)
  ) {
    claimType = "daycare";
  }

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

  const baseCopay = plan.copay;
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
  if (roomFactor < 1) usedClauses.add("4.1");
  if (cataractCap != null) usedClauses.add("4.3");

  const lines = (extraction.lines || []).map((line, i) => {
    const billed = Number(line.amount ?? 0);
    let excluded = 0;
    let prorated = 0;
    let subLimit = 0;
    let copay = 0;
    let annualLimit = 0;
    const reasons = [];
    const clauses = [];

    if (isNonPayable(line)) {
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
  const review = [];
  if (network == null) review.push("Confirm hospital network status before payment.");
  if (fraudFlags.length > 0) review.push("Investigate recorded fraud signals.");
  if (Math.abs(totalBilled - lineTotal) > 1) review.push("Verify mismatch between printed bill and line items.");

  let decision = "approve";
  let reason = "All billed items are admissible within policy limits.";
  if (network == null) {
    decision = "query";
    reason = "Hospital network status is unknown. Confirm in-network or out-of-network status to finalize co-pay.";
  } else if (fraudFlags.length > 0) {
    decision = "query";
    reason = "Claim flagged for manual investigation prior to approval.";
  } else if (totalPayable === 0 && lineTotal > 0) {
    decision = "reject";
    reason = "No payable amount remains after exclusions and policy limits.";
  } else if (totalPayable < lineTotal) {
    decision = "partial";
    reason = `Provisional payable amount after ${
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
  if (network == null) {
    assumptions.push("Network status pending confirmation against Starr hospital directory.");
  }

  const clauses = {};
  for (const id of usedClauses) {
    if (CLAUSE_TEXT[id]) clauses[id] = CLAUSE_TEXT[id];
  }

  return {
    lineTotal: lineTotal.toFixed(2),
    adjudication: {
      version: RULES_VERSION,
      plan: planKey,
      claim_type: claimType,
      network,
      decision,
      payable_amount: network == null ? null : totalPayable.toFixed(2),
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
      rules_version: RULES_VERSION,
      clauses,
      line_clauses: lineClauses,
      amendment: AMENDMENT_M7,
      findings: lines
        .filter((l) => Number(l.excluded) > 0)
        .slice(0, 2)
        .map((l) => ({
          source_page: l.page,
          observation: `${l.description} (₹${Number(l.billed).toLocaleString("en-IN")})`,
          status: "verified",
          clause: "5.1",
          quote: "Non-payable items",
          interpretation: "Potential non-payable item excluded from admissibility.",
        })),
      requires_review: false,
    },
  };
}

function escapeXml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// Build an SVG document scan AND matching normalized OCR word bounding boxes so
// clicking any source link or bill item highlights the exact line on the scan!
export function renderScan(pageSpec) {
  const W = 800;
  const H = 1040;
  const fontSize = 15;
  const rows = [];
  const wordLines = [];

  const pushText = (text, x, y, opts = {}) => {
    const size = opts.size || fontSize;
    const weight = opts.bold ? "700" : "400";
    const fill = opts.color || "#1f2937";
    const tokens = String(text).split(/\s+/).filter(Boolean);
    const charW = size * 0.56;
    const spaceW = size * 0.34;
    let cursor = x;
    const lineWords = [];

    for (const token of tokens) {
      const tw = Math.max(12, token.length * charW);
      lineWords.push({
        text: token,
        confidence: 96,
        left: Math.max(0, (cursor - 2) / W),
        top: Math.max(0, (y - size * 0.9) / H),
        right: Math.min(1, (cursor + tw + 2) / W),
        bottom: Math.min(1, (y + size * 0.25) / H),
      });
      cursor += tw + spaceW;
    }
    if (lineWords.length) wordLines.push(lineWords);

    rows.push(
      `<text x="${x}" y="${y}" font-family="Inter, Arial, sans-serif" font-size="${size}" font-weight="${weight}" fill="${fill}">${escapeXml(text)}</text>`,
    );
  };

  // Document paper background + header band
  rows.push(`<rect width="${W}" height="${H}" fill="#ffffff"/>`);
  rows.push(`<rect x="24" y="24" width="${W - 48}" height="${H - 48}" rx="4" fill="#fcfdfc" stroke="#d5dde2" stroke-width="1.5"/>`);
  rows.push(`<rect x="24" y="24" width="${W - 48}" height="92" rx="4" fill="#edf6f5"/>`);
  pushText(pageSpec.hospital || "Synthetic Hospital", 48, 62, { size: 22, bold: true, color: "#0c4a46" });
  pushText(pageSpec.title || "DOCUMENT SCAN", 48, 92, { size: 13, bold: true, color: "#007e78" });
  rows.push(`<text x="${W - 48}" y="62" text-anchor="end" font-family="monospace" font-size="11" fill="#64748b">SYNTHETIC DEMO</text>`);
  rows.push(`<line x1="48" y1="136" x2="${W - 48}" y2="136" stroke="#d5dde2"/>`);

  let y = 172;
  for (const field of pageSpec.fields || []) {
    pushText(`${field.label} ${field.value}`, 52, y, { size: 15, color: "#111827" });
    y += 34;
  }

  if (pageSpec.lines?.length) {
    y += 14;
    rows.push(`<rect x="48" y="${y - 24}" width="${W - 96}" height="34" fill="#f1f5f9"/>`);
    pushText("Itemized Charges", 56, y - 2, { size: 14, bold: true, color: "#334155" });
    y += 34;
    for (const item of pageSpec.lines) {
      pushText(`${item.description} ${Number(item.amount).toLocaleString("en-IN")}`, 56, y, {
        size: 14,
        color: "#1e293b",
      });
      rows.push(`<line x1="56" y1="${y + 12}" x2="${W - 56}" y2="${y + 12}" stroke="#eef2f6"/>`);
      y += 34;
    }
  }

  if (pageSpec.total != null) {
    y += 14;
    rows.push(`<rect x="48" y="${y - 24}" width="${W - 96}" height="42" fill="#edf6f5" stroke="#b9ded9"/>`);
    pushText(`Grand Total ${Number(pageSpec.total).toLocaleString("en-IN")}`, 56, y + 3, {
      size: 17,
      bold: true,
      color: "#0c4a46",
    });
    y += 46;
  }

  if (pageSpec.note) {
    y += 18;
    rows.push(`<rect x="48" y="${y - 22}" width="${W - 96}" height="${44 + (pageSpec.noteLines?.length || 1) * 24}" rx="4" fill="#fffbeb" stroke="#fde68a"/>`);
    pushText(pageSpec.note, 60, y, { size: 13, bold: true, color: "#92400e" });
    let ny = y + 26;
    for (const line of pageSpec.noteLines || []) {
      pushText(line, 60, ny, { size: 14, color: "#451a03" });
      ny += 24;
    }
    y = ny + 20;
  }

  rows.push(`<text x="${W / 2}" y="${H - 44}" text-anchor="middle" font-family="Inter, Arial, sans-serif" font-size="11" fill="#94a3b8">Page ${pageSpec.pageNumber || 1} · Starr Health Synthetic Claims Archive</text>`);

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${rows.join("")}</svg>`;
  return { buffer: Buffer.from(svg, "utf8"), mime: "image/svg+xml", words: wordLines };
}

function makeSeedClaim(def) {
  const {
    claim_id,
    policy_number,
    plan,
    owner = null,
    status = "ready",
    network,
    createdAgoMinutes,
    processingSeconds = 6,
    queueSeconds = 2,
    patient_name,
    age,
    dob,
    hospital_name,
    admission_date,
    discharge_date,
    diagnosis,
    procedure,
    bill_number,
    room_type = "Single Room",
    daily_room_rent = 5000,
    stay_label,
    stay_hours,
    lines,
    total_billed,
    fraud_flags = [],
    duplicate_bills = [],
    hindi = null,
    review = null,
    submission = null,
    error = null,
    sourcesMeta,
    extraEvents = [],
  } = def;

  const createdAt = new Date(Date.now() - createdAgoMinutes * 60000);
  const startedAt = new Date(createdAt.getTime() + queueSeconds * 1000);
  const finishedAt = new Date(startedAt.getTime() + processingSeconds * 1000);
  const correlation_id = `corr-${claim_id.toLowerCase()}-001`;

  const sources = sourcesMeta || [
    { file: `${claim_id}_bill.pdf`, page: 1 },
    { file: `${claim_id}_discharge.pdf`, page: 1 },
  ];

  const pageAssets = new Map();
  let result = null;

  const policy = {
    policy_number,
    plan,
    sum_insured: PLANS[plan].annualLimit,
    remaining_annual_limit: PLANS[plan].annualLimit,
    inception_date: "2022-04-01",
    date_of_birth: dob,
  };

  if (status === "ready") {
    const extraction = {
      patient_name,
      age,
      hospital_name,
      admission_date,
      discharge_date,
      diagnosis,
      procedure,
      bill_number,
      total_billed,
      pages: [
        {
          page_number: 1,
          document_type: "hospital_bill",
          subtype: "itemized_bill",
          duplicate_of: null,
          patient_name,
          age,
          hospital_name,
          admission_date,
          discharge_date,
          bill_number,
          room_type,
          daily_room_rent,
          stay_label,
          total_billed,
        },
        {
          page_number: 2,
          document_type: "discharge_summary",
          duplicate_of: null,
          patient_name,
          age,
          hospital_name,
          admission_date,
          discharge_date,
          diagnosis,
          procedure,
          hindi,
          eligibility: stay_hours
            ? [{ field: "stay_hours", value: String(stay_hours), quote: `Total hospital stay ${stay_hours} hours` }]
            : [],
        },
      ],
      lines: lines.map((l) => ({ ...l, page: 1 })),
      sources: {
        patient_name: 1,
        age: 1,
        hospital_name: 1,
        admission_date: 1,
        discharge_date: 1,
        diagnosis: 2,
        procedure: 2,
        bill_number: 1,
        total_billed: 1,
      },
    };

    const priced = adjudicateClaim(extraction, policy, network, fraud_flags);
    const billedMinusLines = round2(Number(total_billed) - Number(priced.lineTotal));
    const fields = {
      patient_name: {
        value: patient_name,
        page: 1,
        status: fraud_flags.includes("name_age_mismatch") ? "conflict" : "verified",
        reason: fraud_flags.includes("name_age_mismatch")
          ? "Age on bill differs from policy schedule"
          : "Matched across documents",
        evidence: [
          { value: patient_name, page: 1, source: "hospital_bill", comparison: "matched" },
          { value: patient_name, page: 2, source: "discharge_summary", comparison: "matched" },
        ],
      },
      age: {
        value: age,
        page: 1,
        status: fraud_flags.includes("name_age_mismatch") ? "conflict" : "verified",
        reason: fraud_flags.includes("name_age_mismatch") ? "age_mismatch" : "policy_dob_at_admission",
        evidence: fraud_flags.includes("name_age_mismatch")
          ? [
              { value: age, page: 1, source: "hospital_bill", comparison: "conflict" },
              { value: age - 8, page: 2, source: "discharge_summary", comparison: "conflict" },
            ]
          : [{ value: age, page: 1, source: "hospital_bill", comparison: "matched" }],
      },
      hospital_name: {
        value: hospital_name,
        page: 1,
        status: "verified",
        reason: "Matched across documents",
        evidence: [{ value: hospital_name, page: 1, source: "hospital_bill", comparison: "matched" }],
      },
      admission_date: {
        value: admission_date,
        page: 1,
        status: fraud_flags.includes("impossible_dates") ? "conflict" : "verified",
        reason: "Matched",
        evidence: [{ value: admission_date, page: 1, source: "hospital_bill", comparison: "matched" }],
      },
      discharge_date: {
        value: discharge_date,
        page: 1,
        status: fraud_flags.includes("impossible_dates") ? "conflict" : "verified",
        reason: "Matched",
        evidence: [{ value: discharge_date, page: 1, source: "hospital_bill", comparison: "matched" }],
      },
      diagnosis: {
        value: diagnosis,
        page: 2,
        status: "verified",
        reason: "Extracted from discharge summary",
        evidence: [{ value: diagnosis, page: 2, source: "discharge_summary", comparison: "matched" }],
      },
      procedure: {
        value: procedure,
        page: 2,
        status: "verified",
        reason: "Extracted from discharge summary",
        evidence: [{ value: procedure, page: 2, source: "discharge_summary", comparison: "matched" }],
      },
      bill_number: {
        value: bill_number,
        page: 1,
        status: "verified",
        reason: "Extracted from bill",
        evidence: [{ value: bill_number, page: 1, source: "hospital_bill", comparison: "matched" }],
      },
      total_billed: {
        value: total_billed,
        page: 1,
        status: fraud_flags.includes("total_mismatch") ? "conflict" : "verified",
        reason: fraud_flags.includes("total_mismatch")
          ? "Printed total differs from sum of line items"
          : "Matches sum of line items",
        evidence: [{ value: total_billed, page: 1, source: "hospital_bill", comparison: "matched" }],
      },
    };

    result = {
      policy,
      extraction,
      reconciliation: {
        fields,
        requires_review: fraud_flags.length > 0 || network == null,
        billed_minus_lines: billedMinusLines.toFixed(2),
        impossible_date_pages: fraud_flags.includes("impossible_dates") ? [1, 2] : [],
        hindi_review_pages: hindi?.unclear ? [2] : [],
      },
      line_total: priced.lineTotal,
      fraud_flags: [...fraud_flags],
      duplicate_bills,
      adjudication: priced.adjudication,
      policy_evidence: priced.policy_evidence,
    };

    if (review) {
      result.review = review;
    }

    // Generate crisp SVG scans + matching OCR word coordinates
    pageAssets.set(
      1,
      renderScan({
        hospital: hospital_name,
        title: `FINAL HOSPITAL BILL · ${bill_number}`,
        pageNumber: 1,
        fields: [
          { label: "Patient Name:", value: patient_name },
          { label: "Age:", value: String(age) },
          { label: "Policy Number:", value: policy_number },
          { label: "Bill Number:", value: bill_number },
          { label: "Admission Date:", value: admission_date },
          { label: "Discharge Date:", value: discharge_date },
          { label: "Room Type:", value: `${room_type} (₹${daily_room_rent}/day)` },
        ],
        lines,
        total: total_billed,
      }),
    );

    pageAssets.set(
      2,
      renderScan({
        hospital: hospital_name,
        title: "DISCHARGE SUMMARY",
        pageNumber: 2,
        fields: [
          { label: "Patient Name:", value: patient_name },
          { label: "Age:", value: String(fraud_flags.includes("name_age_mismatch") ? age - 8 : age) },
          { label: "Admission Date:", value: admission_date },
          { label: "Discharge Date:", value: discharge_date },
          { label: "Diagnosis:", value: diagnosis },
          { label: "Procedure:", value: procedure },
          ...(stay_hours ? [{ label: "Total Stay:", value: `${stay_hours} hours` }] : []),
        ],
        note: hindi ? "Handwritten Clinical Note (Hindi)" : "Attending Physician Notes",
        noteLines: hindi
          ? [hindi.original, `Translation: ${hindi.english}`]
          : [
              `Patient admitted for ${diagnosis}.`,
              `${procedure} completed without complications.`,
              "Stable at discharge; follow-up advised in 7 days.",
            ],
      }),
    );
  } else {
    pageAssets.set(
      1,
      renderScan({
        hospital: hospital_name || "Pending Extraction",
        title: `UPLOADED PACKET · ${claim_id}`,
        pageNumber: 1,
        fields: [
          { label: "Claim ID:", value: claim_id },
          { label: "Policy Number:", value: policy_number },
          { label: "Status:", value: status.toUpperCase() },
        ],
        note: status === "failed" ? "Processing Failure" : "Processing",
        noteLines: [error || "Document extraction in progress."],
      }),
    );
  }

  let nextEventId = 1;
  const events = [
    {
      event_id: nextEventId++,
      occurred_at: createdAt.toISOString(),
      attempt: 1,
      event_type: "claim_uploaded",
      actor_type: "system",
      actor_id: "intake",
      reason: `Claim packet uploaded (${sources.length} pages)`,
      before_state: null,
      after_state: { status: "queued", policy_number },
    },
    {
      event_id: nextEventId++,
      occurred_at: startedAt.toISOString(),
      attempt: 1,
      event_type: "processing_started",
      actor_type: "system",
      actor_id: "worker",
      reason: "Policy lookup and document extraction started",
      before_state: { status: "queued" },
      after_state: { status: "processing" },
    },
    {
      event_id: nextEventId++,
      occurred_at: finishedAt.toISOString(),
      attempt: 1,
      event_type: status === "failed" ? "processing_failed" : "adjudication_saved",
      actor_type: "system",
      actor_id: "rules_engine",
      reason:
        status === "failed"
          ? error || "Extraction timeout"
          : `Rules ${RULES_VERSION} computed provisional ruling`,
      before_state: { status: "processing" },
      after_state:
        status === "failed"
          ? { status: "failed", error }
          : {
              status: "ready",
              decision: result.adjudication.decision,
              payable_amount: result.adjudication.payable_amount,
            },
    },
    ...extraEvents.map((e) => ({ ...e, event_id: nextEventId++ })),
  ];

  const revisions = new Map();
  if (result) revisions.set(1, structuredClone(result));

  return {
    claim_id,
    revision: review ? 2 : 1,
    policy_number,
    owner,
    status,
    attempts: 1,
    error,
    created_at: createdAt.toISOString(),
    started_at: startedAt.toISOString(),
    finished_at: status === "ready" || status === "failed" ? finishedAt.toISOString() : null,
    correlation_id,
    network,
    saved_steps: status === "ready" ? ["extraction", "policy"] : ["policy"],
    sources,
    pageAssets,
    result,
    revisions,
    events,
    nextEventId,
    submission,
  };
}

export function createSeedClaims() {
  const claims = new Map();
  const defs = [
    {
      claim_id: "CLM041",
      policy_number: "STH2400041",
      plan: "FAMILY",
      network: true,
      createdAgoMinutes: 28,
      patient_name: "Ananya Deshmukh",
      age: 34,
      dob: "1992-05-14",
      hospital_name: "Sahyadri Multispeciality Hospital",
      admission_date: "2026-12-10",
      discharge_date: "2026-12-13",
      diagnosis: "Acute appendicitis",
      procedure: "Laparoscopic appendectomy",
      bill_number: "SMH-2026-8841",
      room_type: "Single Room",
      daily_room_rent: 5500,
      total_billed: 64200,
      lines: [
        { category: "room_rent", description: "Single Room Rent (3 days)", amount: 16500 },
        { category: "surgeon", description: "Surgeon Fees", amount: 22000 },
        { category: "ot", description: "Operation Theatre Charges", amount: 12500 },
        { category: "pharmacy", description: "Pharmacy and Medicines", amount: 8200 },
        { category: "diagnostics", description: "Lab Diagnostics", amount: 5000 },
      ],
    },
    {
      claim_id: "CLM042",
      policy_number: "STH2400088",
      plan: "SENIOR",
      network: true,
      createdAgoMinutes: 46,
      patient_name: "Rameshwar Kulkarni",
      age: 68,
      dob: "1958-03-02",
      hospital_name: "Deccan Eye Institute",
      admission_date: "2026-12-15",
      discharge_date: "2026-12-15",
      diagnosis: "Right eye senile cataract",
      procedure: "Phacoemulsification cataract surgery",
      bill_number: "DEI-9042",
      room_type: "Day-care bed",
      daily_room_rent: 4500,
      stay_label: "Day-care procedure",
      stay_hours: 6,
      total_billed: 38600,
      lines: [
        { category: "surgeon", description: "Cataract Surgeon Fees", amount: 16000 },
        { category: "implants", description: "Foldable IOL Implant", amount: 14000 },
        { category: "ot", description: "Day-care OT Charges", amount: 6500 },
        { category: "non_payable", description: "Admission Kit", amount: 1200 },
        { category: "non_payable", description: "Toiletries", amount: 900 },
      ],
    },
    {
      claim_id: "CLM043",
      policy_number: "STH2400112",
      plan: "FAMILY",
      network: null,
      createdAgoMinutes: 72,
      patient_name: "Vikramaditya Nair",
      age: 41,
      dob: "1985-08-22",
      hospital_name: "Sunrise Care Clinic",
      admission_date: "2026-12-08",
      discharge_date: "2026-12-11",
      diagnosis: "Dengue fever with thrombocytopenia",
      procedure: "Conservative inpatient management",
      bill_number: "SCC-26-441",
      room_type: "Single Room",
      daily_room_rent: 7500,
      total_billed: 54500,
      lines: [
        { category: "room_rent", description: "Single Room Rent (3 days)", amount: 22500 },
        { category: "nursing", description: "Nursing Charges", amount: 9000 },
        { category: "doctor", description: "Physician Visit Fees", amount: 10500 },
        { category: "pharmacy", description: "IV Fluids and Medicines", amount: 7500 },
        { category: "diagnostics", description: "Daily CBC and Platelet Panel", amount: 5000 },
      ],
    },
    {
      claim_id: "CLM044",
      policy_number: "STH2400159",
      plan: "SMART",
      network: false,
      createdAgoMinutes: 105,
      patient_name: "Meenakshi Iyer",
      age: 64,
      dob: "1962-11-11",
      hospital_name: "Kaveri Heart & Specialty",
      admission_date: "2026-12-03",
      discharge_date: "2026-12-06",
      diagnosis: "Cholelithiasis",
      procedure: "Laparoscopic cholecystectomy",
      bill_number: "KHS-7102",
      room_type: "Single Room",
      daily_room_rent: 6000,
      total_billed: 84000,
      fraud_flags: ["total_mismatch"],
      lines: [
        { category: "room_rent", description: "Single Room Rent (3 days)", amount: 18000 },
        { category: "surgeon", description: "Surgeon Fees", amount: 28000 },
        { category: "ot", description: "OT Charges", amount: 15000 },
        { category: "pharmacy", description: "Medicines and Consumables", amount: 14500 },
        { category: "non_payable", description: "Attendant Charges", amount: 2500 },
      ],
      hindi: {
        original: "मरीज़ को पेट दर्द और बुखार था। ऑपरेशन सफल रहा।",
        english: "Patient had abdominal pain and fever. Surgery was successful.",
        handwritten: true,
        unclear: true,
      },
    },
    {
      claim_id: "CLM045",
      policy_number: "STH2400201",
      plan: "FAMILY",
      network: true,
      owner: "kavya_r",
      createdAgoMinutes: 180,
      patient_name: "Siddharth Rao",
      age: 29,
      dob: "1997-01-19",
      hospital_name: "Apollo Jubilee Care",
      admission_date: "2026-12-01",
      discharge_date: "2026-12-03",
      diagnosis: "Renal calculi",
      procedure: "Ureteroscopic lithotripsy",
      bill_number: "AJC-11820",
      room_type: "Single Room",
      daily_room_rent: 5000,
      total_billed: 49000,
      lines: [
        { category: "room_rent", description: "Single Room Rent (2 days)", amount: 10000 },
        { category: "surgeon", description: "Urologist Fees", amount: 19000 },
        { category: "ot", description: "OT Charges", amount: 12000 },
        { category: "pharmacy", description: "Medicines", amount: 8000 },
      ],
      review: {
        action: "approve",
        decision: "approve",
        payable_amount: "49000.00",
        reason: "Verified discharge summary and bill totals against FAMILY floater policy.",
        officer: "kavya_r",
        reviewed_at: new Date(Date.now() - 120 * 60000).toISOString(),
        active_seconds: 145,
      },
      extraEvents: [
        {
          occurred_at: new Date(Date.now() - 130 * 60000).toISOString(),
          attempt: 1,
          event_type: "owner_assigned",
          actor_type: "officer",
          actor_id: "kavya_r",
          reason: "Claim assigned for review",
          before_state: { owner: null },
          after_state: { owner: "kavya_r" },
        },
        {
          occurred_at: new Date(Date.now() - 120 * 60000).toISOString(),
          attempt: 1,
          event_type: "approve",
          actor_type: "officer",
          actor_id: "kavya_r",
          reason: "Verified discharge summary and bill totals against FAMILY floater policy.",
          before_state: { revision: 1 },
          after_state: { revision: 2, decision: "approve", payable_amount: "49000.00", active_seconds: 145 },
        },
      ],
      submission: {
        state: "accepted",
        revision: 2,
        attempts: 1,
        reference: "CORE-2026-849201",
        request_id: "req-clm045-001",
        error: null,
        observed: {
          amount: "49000.00",
          status: "accepted",
          reference: "CORE-2026-849201",
        },
      },
    },
    {
      claim_id: "CLM046",
      policy_number: "STH2400233",
      plan: "SENIOR",
      network: true,
      owner: "Demo",
      createdAgoMinutes: 220,
      patient_name: "Harish Chandra Verma",
      age: 71,
      dob: "1955-09-09",
      hospital_name: "Indraprastha Metro Hospital",
      admission_date: "2026-12-04",
      discharge_date: "2026-12-07",
      diagnosis: "Community-acquired pneumonia",
      procedure: "Inpatient IV antibiotic therapy",
      bill_number: "IMH-5591",
      room_type: "General Ward",
      daily_room_rent: 3500,
      total_billed: 42000,
      lines: [
        { category: "room_rent", description: "General Ward (3 days)", amount: 10500 },
        { category: "nursing", description: "Nursing Care", amount: 6500 },
        { category: "doctor", description: "Pulmonologist Fees", amount: 9000 },
        { category: "pharmacy", description: "IV Antibiotics", amount: 11000 },
        { category: "diagnostics", description: "Chest X-Ray and Labs", amount: 5000 },
      ],
      review: {
        action: "override",
        decision: "partial",
        payable_amount: "31500.00",
        reason: "Adjusted co-pay per manual endorsement verification.",
        officer: "Demo",
        reviewed_at: new Date(Date.now() - 190 * 60000).toISOString(),
        active_seconds: 210,
      },
      extraEvents: [
        {
          occurred_at: new Date(Date.now() - 190 * 60000).toISOString(),
          attempt: 1,
          event_type: "override",
          actor_type: "officer",
          actor_id: "Demo",
          reason: "Adjusted co-pay per manual endorsement verification.",
          before_state: { revision: 1, decision: "partial", payable_amount: "33600.00" },
          after_state: { revision: 2, decision: "partial", payable_amount: "31500.00", active_seconds: 210 },
        },
      ],
    },
    {
      claim_id: "CLM047",
      policy_number: "STH2400289",
      plan: "FAMILY",
      network: true,
      createdAgoMinutes: 300,
      patient_name: "Priya Menon",
      age: 38,
      dob: "1988-02-27",
      hospital_name: "Lakeside Surgical Center",
      admission_date: "2026-12-06",
      discharge_date: "2026-12-08",
      diagnosis: "Inguinal hernia",
      procedure: "Mesh hernioplasty",
      bill_number: "LSC-3320",
      room_type: "Single Room",
      daily_room_rent: 6000,
      total_billed: 58000,
      fraud_flags: ["duplicate_bill"],
      duplicate_bills: [
        {
          page: 1,
          matched_claim_id: "CLM031",
          matched_page: 1,
          reason: "matching_bill_number_and_amount",
        },
      ],
      lines: [
        { category: "room_rent", description: "Single Room Rent (2 days)", amount: 12000 },
        { category: "surgeon", description: "Surgeon Fees", amount: 22000 },
        { category: "implants", description: "Surgical Mesh", amount: 11000 },
        { category: "ot", description: "OT Charges", amount: 9000 },
        { category: "pharmacy", description: "Pharmacy", amount: 4000 },
      ],
    },
    {
      claim_id: "CLM048",
      policy_number: "STH2400315",
      plan: "SENIOR",
      network: true,
      owner: "rohan_s",
      createdAgoMinutes: 420,
      patient_name: "Savitri Devi",
      age: 66,
      dob: "1960-07-07",
      hospital_name: "Fortis Heritage Hospital",
      admission_date: "2026-12-02",
      discharge_date: "2026-12-05",
      diagnosis: "Osteoarthritis right knee",
      procedure: "Total knee replacement",
      bill_number: "FHH-9901",
      room_type: "Single Room",
      daily_room_rent: 6500,
      total_billed: 145000,
      lines: [
        { category: "room_rent", description: "Single Room Rent (3 days)", amount: 19500 },
        { category: "surgeon", description: "Orthopaedic Surgeon Fees", amount: 42000 },
        { category: "implants", description: "Knee Prosthesis Implant", amount: 58000 },
        { category: "ot", description: "OT Charges", amount: 15500 },
        { category: "pharmacy", description: "Medicines and Consumables", amount: 10000 },
      ],
      review: {
        action: "request_evidence",
        reason: "Upload signed implant sticker and batch invoice before approving prosthesis cost.",
        officer: "rohan_s",
        reviewed_at: new Date(Date.now() - 360 * 60000).toISOString(),
        active_seconds: 95,
      },
      extraEvents: [
        {
          occurred_at: new Date(Date.now() - 360 * 60000).toISOString(),
          attempt: 1,
          event_type: "request_evidence",
          actor_type: "officer",
          actor_id: "rohan_s",
          reason: "Upload signed implant sticker and batch invoice before approving prosthesis cost.",
          before_state: { revision: 1 },
          after_state: { revision: 2, action: "request_evidence", active_seconds: 95 },
        },
      ],
    },
    {
      claim_id: "CLM049",
      policy_number: "STH2400340",
      plan: "FAMILY",
      network: true,
      createdAgoMinutes: 510,
      status: "failed",
      patient_name: null,
      hospital_name: "City Care Annex",
      error: "OCR extraction timed out after 3 attempts",
      lines: [],
      total_billed: null,
    },
  ];

  for (const def of defs) {
    claims.set(def.claim_id, makeSeedClaim(def));
  }
  return claims;
}
