import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261231112351_session_supersession",
  statements: [
    `
        CREATE TABLE \`session_supersession\` (
          \`session_id\` text PRIMARY KEY,
          \`successor_id\` text NOT NULL,
          \`state\` text NOT NULL,
          \`time_committed\` integer,
          CONSTRAINT \`fk_session_supersession_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `,
  ],
}

export default migration
