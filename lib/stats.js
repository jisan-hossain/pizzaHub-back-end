import { MENU_STATUSES, ORDER_STATUSES } from "./constants.js";

export async function getOrderStatusStats(db, match = {}) {
  const rows = await db
    .collection("orders")
    .aggregate([
      { $match: match },
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          totalAmount: {
            $sum: { $ifNull: ["$totalPrice", { $ifNull: ["$priceSnapshot", 0] }] },
          },
        },
      },
    ])
    .toArray();

  const stats = {
    total: 0,
    pending: 0,
    accepted: 0,
    rejected: 0,
    cancelled: 0,
    totalValue: 0,
  };

  for (const row of rows) {
    if (ORDER_STATUSES.includes(row._id)) stats[row._id] = row.count;
    stats.total += row.count;
    stats.totalValue += Number(row.totalAmount) || 0;
  }

  return stats;
}

export function orderStatusChart(stats) {
  return ORDER_STATUSES.map((status) => ({
    status,
    name: status.charAt(0).toUpperCase() + status.slice(1),
    value: Number(stats?.[status]) || 0,
  }));
}

export async function getMenuStatusStats(db, match = {}) {
  const rows = await db
    .collection("menuItems")
    .aggregate([{ $match: match }, { $group: { _id: "$status", count: { $sum: 1 } } }])
    .toArray();

  const stats = { total: 0, active: 0, pending: 0, approved: 0, rejected: 0, inactive: 0 };
  for (const row of rows) {
    if (MENU_STATUSES.includes(row._id)) stats[row._id] = row.count;
    stats.total += row.count;
  }

  stats.active = await db.collection("menuItems").countDocuments({
    ...match,
    status: "approved",
    isAvailable: true,
  });

  return stats;
}

export function menuStatusChart(stats) {
  return [
    { status: "pending", name: "Pending", value: Number(stats?.pending) || 0 },
    { status: "approved", name: "Approved", value: Number(stats?.approved) || 0 },
    { status: "rejected", name: "Rejected", value: Number(stats?.rejected) || 0 },
    { status: "inactive", name: "Inactive", value: Number(stats?.inactive) || 0 },
  ];
}
