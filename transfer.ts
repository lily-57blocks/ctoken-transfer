/**
 * Transfer FSB tokens from App Provider to a recipient via Canton JSON Ledger API v2.
 *
 * Usage:
 *   npx tsx transfer.ts <recipient-username> <amount>
 *
 * Example:
 *   npx tsx transfer.ts app-user-2 100
 */

import jwt from "jsonwebtoken";

const CANTON_HOST = process.env.CANTON_HOST ?? "localhost";
const APP_PROVIDER_PORT = 3975;
const APP_USER_PORT = 2975;
const JWT_SECRET = "unsafe";
const AUDIENCE = "https://canton.network.global";
const PACKAGE_NAME = "ctoken-fsb";
const PACKAGE_ID = process.env.CTOKEN_PACKAGE_ID ?? "b7828fbd323e13ff957ff884e78d716d7933e0e560b3c231b50cf929fba71e2d";

function generateJwt(sub: string): string {
  return jwt.sign({ sub, aud: AUDIENCE }, JWT_SECRET, { algorithm: "HS256" });
}

async function apiCall(
  port: number,
  path: string,
  token: string,
  body?: unknown
): Promise<unknown> {
  const url = `http://${CANTON_HOST}:${port}${path}`;
  const res = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${res.status} ${path}: ${text}`);
  }
  return text ? JSON.parse(text) : {};
}

async function getUserParty(
  port: number,
  username: string,
  token: string
): Promise<string> {
  const res = (await apiCall(port, `/v2/users/${username}`, token)) as {
    user: { primaryParty: string };
  };
  return res.user.primaryParty;
}

async function getLedgerEnd(port: number, token: string): Promise<number> {
  const res = (await apiCall(port, "/v2/state/ledger-end", token)) as {
    offset: number;
  };
  return res.offset;
}

interface ActiveContract {
  workflowId: string;
  contractEntry: {
    JsActiveContract: {
      createdEvent: {
        contractId: string;
        templateId: string;
        createArgument: Record<string, unknown>;
        packageName: string;
      };
    };
  };
}

async function queryActiveContracts(
  port: number,
  token: string,
  party: string,
  templateId: string
): Promise<ActiveContract[]> {
  const offset = await getLedgerEnd(port, token);
  const res = (await apiCall(port, "/v2/state/active-contracts", token, {
    filter: {
      filtersByParty: {
        [party]: {
          templateFilters: [{ templateId }],
        },
      },
    },
    activeAtOffset: offset,
  })) as ActiveContract[];

  return res.filter(
    (c) =>
      c.contractEntry?.JsActiveContract?.createdEvent?.packageName ===
        PACKAGE_NAME &&
      c.contractEntry?.JsActiveContract?.createdEvent?.templateId?.startsWith(
        PACKAGE_ID
      )
  );
}

async function submitCommand(
  port: number,
  token: string,
  actAs: string[],
  commands: unknown[],
  workflowId: string
): Promise<unknown> {
  return apiCall(port, "/v2/commands/submit-and-wait", token, {
    commands,
    workflowId,
    applicationId: "ledger-api-user",
    commandId: `${workflowId}-${Date.now()}`,
    deduplicationPeriod: { Empty: {} },
    actAs,
    readAs: actAs,
    submissionId: `${workflowId}-${Date.now()}`,
    disclosedContracts: [],
    domainId: "",
    packageIdSelectionPreference: [],
  });
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const recipientUsername = process.argv[2];
  const amount = parseFloat(process.argv[3]);

  if (!recipientUsername || isNaN(amount) || amount <= 0) {
    console.error("Usage: npx tsx transfer.ts <recipient-username> <amount>");
    console.error("Example: npx tsx transfer.ts app-user-2 100");
    process.exit(1);
  }

  const adminToken = generateJwt("ledger-api-user");

  // Resolve the recipient's participant port
  let recipientPort: number;
  if (recipientUsername.startsWith("app-provider")) {
    recipientPort = APP_PROVIDER_PORT;
  } else if (recipientUsername.startsWith("app-user")) {
    recipientPort = APP_USER_PORT;
  } else {
    console.error(`Unknown user prefix: ${recipientUsername}`);
    process.exit(1);
  }

  // 1. Get parties
  console.log("=== Resolving parties ===");
  const adminParty = await getUserParty(
    APP_PROVIDER_PORT,
    "ledger-api-user",
    adminToken
  );
  const recipientParty = await getUserParty(
    recipientPort,
    recipientUsername,
    adminToken
  );
  console.log(`  Sender (admin): ${adminParty}`);
  console.log(`  Recipient:      ${recipientParty}`);

  // 2. Find sender's FSBHolding
  console.log("\n=== Finding sender's FSBHolding ===");
  const holdings = await queryActiveContracts(
    APP_PROVIDER_PORT,
    adminToken,
    adminParty,
    `#${PACKAGE_NAME}:CToken.FSBHolding:FSBHolding`
  );

  const senderHolding = holdings.find(
    (h) =>
      h.contractEntry.JsActiveContract.createdEvent.createArgument.owner ===
      adminParty
  );
  if (!senderHolding) {
    throw new Error("No FSBHolding found for sender");
  }

  const holding = senderHolding.contractEntry.JsActiveContract.createdEvent;
  const holdingAmount = parseFloat(holding.createArgument.amount as string);
  console.log(`  Holding: ${holding.contractId.substring(0, 24)}...`);
  console.log(`  Balance: ${holdingAmount} FSB`);

  if (holdingAmount < amount) {
    throw new Error(
      `Insufficient balance: have ${holdingAmount}, need ${amount}`
    );
  }

  // 3. Execute transfer via FSBHolding_Transfer choice
  console.log(`\n=== Transferring ${amount} FSB to ${recipientUsername} ===`);

  const transferResult = await submitCommand(
    APP_PROVIDER_PORT,
    adminToken,
    [adminParty],
    [
      {
        ExerciseCommand: {
          templateId: `${PACKAGE_ID}:CToken.FSBHolding:FSBHolding`,
          contractId: holding.contractId,
          choice: "FSBHolding_Transfer",
          choiceArgument: {
            recipient: recipientParty,
            transferAmount: amount.toFixed(10),
          },
        },
      },
    ],
    "fsb-transfer"
  );

  console.log("  Transfer submitted:", JSON.stringify(transferResult));

  // 5. Verify balances
  console.log("\n=== Verifying balances ===");

  const senderHoldings = await queryActiveContracts(
    APP_PROVIDER_PORT,
    adminToken,
    adminParty,
    `#${PACKAGE_NAME}:CToken.FSBHolding:FSBHolding`
  );
  const senderBalance = senderHoldings.reduce(
    (sum, h) =>
      sum +
      parseFloat(
        h.contractEntry.JsActiveContract.createdEvent.createArgument
          .amount as string
      ),
    0
  );
  console.log(`  Sender (${adminParty.split("::")[0]}): ${senderBalance} FSB`);

  // The recipient's holding is on the same participant (admin is signatory),
  // so we can query from admin's view
  const allHoldings = await queryActiveContracts(
    APP_PROVIDER_PORT,
    adminToken,
    adminParty,
    `#${PACKAGE_NAME}:CToken.FSBHolding:FSBHolding`
  );
  const recipientBalance = allHoldings
    .filter(
      (h) =>
        h.contractEntry.JsActiveContract.createdEvent.createArgument.owner ===
        recipientParty
    )
    .reduce(
      (sum, h) =>
        sum +
        parseFloat(
          h.contractEntry.JsActiveContract.createdEvent.createArgument
            .amount as string
        ),
      0
    );
  console.log(
    `  Recipient (${recipientUsername}): ${recipientBalance} FSB`
  );

  console.log("\n===========================================");
  console.log(` Transfer complete!`);
  console.log(` ${amount} FSB -> ${recipientUsername}`);
  console.log("===========================================");
}

main().catch((err) => {
  console.error("Transfer failed:", err.message);
  process.exit(1);
});
