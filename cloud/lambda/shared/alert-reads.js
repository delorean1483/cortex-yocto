'use strict';

// The two DynamoDB reads alert-mail.js needs, for the ingest and fault-handler
// Lambdas. Symlinked into each one's directory, so it has no requires of its
// own: the Lambda passes in its client, which carries the time limits
// (net-limits.js), and the SDK command classes.

function alertReads({ ddb, ScanCommand, GetCommand, usersTable, unitsTable }) {
  return {
    // Every users-table item, with what decides who gets an email.
    scanUsers: async () => {
      const items = [];
      let ExclusiveStartKey;
      do {
        const page = await ddb.send(new ScanCommand({
          TableName: usersTable, ExclusiveStartKey,
          ProjectionExpression: '#e, #a, #r, #f, #u',
          ExpressionAttributeNames: { '#e': 'email', '#a': 'email_alerts', '#r': 'role', '#f': 'fleet_id', '#u': 'units' },
        }));
        items.push(...(page.Items || []));
        ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return items;
    },
    // The fleet the unit is in now, or null.
    unitFleet: async (unit) => {
      const { Item } = await ddb.send(new GetCommand({ TableName: unitsTable, Key: { unit }, ConsistentRead: true }));
      return Item?.fleet_id ?? null;
    },
  };
}

module.exports = { alertReads };
