import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261231140334_session_mail_receipt",
  statements: [
    `
        CREATE TABLE \`session_mail_receipt\` (
          \`message_id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`mail_id\` text NOT NULL,
          \`time_presented\` integer NOT NULL,
          \`time_handled\` integer,
          \`disposition\` text,
          \`reply_id\` text,
          CONSTRAINT \`fk_session_mail_receipt_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `,
    `CREATE INDEX \`session_mail_receipt_session_idx\` ON \`session_mail_receipt\` (\`session_id\`);`,
  ],
}

export default migration
