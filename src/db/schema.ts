import {
  boolean,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
});

export const starrPackets = pgTable("starr_packets", {
  id: text("id").primaryKey(),
  packet: bytea("packet").notNull(),
});

export const starrSummaries = pgTable(
  "starr_summaries",
  {
    claimId: text("claim_id").primaryKey(),
    revision: integer("revision").notNull().default(1),
    policyNumber: text("policy_number").notNull(),
    owner: text("owner"),
    status: text("status").notNull(),
    submissionState: text("submission_state"),
    submissionSendRequested: boolean("submission_send_requested"),
    attempts: integer("attempts").notNull().default(1),
    error: text("error"),
    digest: text("digest"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    finalDecision: text("final_decision"),
    finalPayableAmount: doublePrecision("final_payable_amount"),
    finalTurnaroundSeconds: doublePrecision("final_turnaround_seconds"),
    pageCount: integer("page_count").notNull().default(0),
    network: boolean("network"),
    patientName: text("patient_name"),
    hospitalName: text("hospital_name"),
    admissionDate: text("admission_date"),
    totalBilled: doublePrecision("total_billed"),
    payableAmount: doublePrecision("payable_amount"),
    decision: text("decision"),
    claimType: text("claim_type"),
    fraudFlags: jsonb("fraud_flags").$type<string[]>().notNull().default([]),
    savedSteps: jsonb("saved_steps").$type<string[]>().notNull().default([]),
    reviewStatus: text("review_status").notNull(),
    queueSeconds: doublePrecision("queue_seconds"),
    processingSeconds: doublePrecision("processing_seconds"),
    turnaroundSeconds: doublePrecision("turnaround_seconds"),
    billKeys: jsonb("bill_keys")
      .$type<Array<{ digest?: string; identity?: string | null; page: number }>>()
      .notNull()
      .default([]),
    officerEvents: jsonb("officer_events")
      .$type<
        Array<{
          event_type: string;
          actor_id: string | null;
          active_seconds?: number | null;
        }>
      >()
      .notNull()
      .default([]),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("starr_summaries_created_at_idx").on(table.createdAt),
    index("starr_summaries_status_idx").on(table.status),
    index("starr_summaries_review_status_idx").on(table.reviewStatus),
    index("starr_summaries_owner_idx").on(table.owner),
  ],
);

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  uid: text("uid").notNull().unique(),
  email: text("email").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});
