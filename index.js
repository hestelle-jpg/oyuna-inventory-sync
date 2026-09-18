// index.js
require('dotenv').config();
const express = require('express');

const app = express();

// Shopify API setup
const SHOPIFY_API_VERSION = '2025-10'; // This can be updated later if needed
const SHOPIFY_BASE_URL = `https://${process.env.SHOPIFY_STORE_DOMAIN}/admin/api/${SHOPIFY_API_VERSION}`;

// Simple SKU normalizer: trims and lowercases.
// We DO NOT remove dashes/underscores/spaces so "SEKU Black S" stays distinct.
function normalizeSku(sku) {
  if (!sku || typeof sku !== 'string') return '';
  return sku.trim().toLowerCase();
}

// Helper to call Shopify Admin API with global fetch (Node 18+)
async function shopifyRequest(method, path, body = null) {
  const url = `${SHOPIFY_BASE_URL}${path}`;

  const options = {
    method,
    headers: {
      'X-Shopify-Access-Token': process.env.SHOPIFY_ADMIN_ACCESS_TOKEN,
      'Content-Type': 'application/json',
    },
  };

  if (body) {
    options.body = JSON.stringify(body);
  }

  const res = await fetch(url, options);

  if (!res.ok) {
    const text = await res.text();
    console.error(`Shopify ${method} ${path} error:`, res.status, text);
    throw new Error(`Shopify API error: ${res.status}`);
  }

  return res.json();
}

// Fetch ALL variants across all pages using since_id pagination
async function fetchAllVariants() {
  let allVariants = [];
  let sinceId = null;

  while (true) {
    const path = sinceId
      ? `/variants.json?limit=250&since_id=${sinceId}`
      : `/variants.json?limit=250`;

    const res = await shopifyRequest('GET', path);
    const batch = Array.isArray(res.variants) ? res.variants : [];

    console.log(`Fetched ${batch.length} variant(s) from ${path}`);

    if (batch.length === 0) {
      break;
    }

    allVariants = allVariants.concat(batch);

    // If fewer than 250, we've reached the last page
    if (batch.length < 250) {
      break;
    }

    // Prepare for next page
    sinceId = batch[batch.length - 1].id;
  }

  console.log(`Total variants fetched across all pages: ${allVariants.length}`);
  return allVariants;
}

// ---- Core sync logic ----
async function syncDuplicateSkusFromInventoryLevelUpdate(payload) {
  const { inventory_item_id, location_id, available } = payload;

  if (!inventory_item_id || !location_id) {
    console.log('Missing inventory_item_id or location_id in webhook payload');
    return;
  }

  console.log('----- Inventory webhook received -----');
  console.log(
    `Inventory update: item=${inventory_item_id}, location=${location_id}, available=${available}`
  );

  // 1. Get inventory item to read SKU
  const inventoryItemRes = await shopifyRequest(
    'GET',
    `/inventory_items.json?ids=${inventory_item_id}`
  );

  const items = inventoryItemRes.inventory_items || [];
  const inventoryItem = items[0];

  if (!inventoryItem) {
    console.log('Inventory item not found in Admin API, skipping sync');
    return;
  }

  const sourceSkuRaw = inventoryItem.sku;

  if (!sourceSkuRaw) {
    console.log('No SKU on inventory item, skipping sync');
    return;
  }

  const sourceSkuKey = normalizeSku(sourceSkuRaw);

  console.log(`Source SKU (raw): ${sourceSkuRaw}`);
  console.log(`Source SKU (normalized key): "${sourceSkuKey}"`);

  // 2. Fetch ALL variants (across all pages) and filter by EXACT normalized SKU.
  const allVariants = await fetchAllVariants();

  // 3. Filter by exact normalized SKU match
  const matchingVariants = allVariants.filter((v) => {
    const vSku = v.sku || '';
    const vKey = normalizeSku(vSku);
    return vKey === sourceSkuKey;
  });

  console.log(
    `Found ${matchingVariants.length} variant(s) with EXACT normalized SKU match "${sourceSkuKey}".`
  );

  if (matchingVariants.length === 0) {
    console.log('No variants with this SKU found, nothing to sync.');
    return;
  }

  // Optional: debug log just the matching ones
  console.log('--- Matching variants for this SKU ---');
  for (const v of matchingVariants) {
    console.log(
      `Variant id=${v.id}, inventory_item_id=${v.inventory_item_id}, sku="${v.sku}", inventory_management=${v.inventory_management}`
    );
  }
  console.log('--- End of matching variants ---');

  // 4. For each other variant with same SKU:
  for (const variant of matchingVariants) {
    const vInventoryItemId = variant.inventory_item_id;

    // Skip the source inventory item if it happens to be in this list
    if (String(vInventoryItemId) === String(inventory_item_id)) {
      console.log(
        `Skipping source variant ${variant.id} (inventory_item_id=${vInventoryItemId}).`
      );
      continue;
    }

    // Skip variants that don't track inventory in Shopify
    if (variant.inventory_management !== 'shopify') {
      console.log(
        `Variant ${variant.id} does not track inventory in Shopify (inventory_management=${variant.inventory_management}), skipping`
      );
      continue;
    }

    console.log(
      `Syncing variant ${variant.id} (inventory_item_id=${vInventoryItemId}) to available=${available} at location ${location_id}`
    );

    // 5. Set inventory level for this inventory_item_id at this location
    await shopifyRequest('POST', '/inventory_levels/set.json', {
      location_id: Number(location_id),
      inventory_item_id: Number(vInventoryItemId),
      available: Number(available),
    });
  }

  console.log('Sync complete for SKU', sourceSkuRaw);
}

// ---- Webhook endpoint ----
// Accept ANY raw body so we can see exactly what Shopify sends.
app.post(
  '/webhooks/inventory-levels',
  express.text({ type: '*/*' }),
  async (req, res) => {
    res.status(200).send('ok');

    console.log('----- Incoming webhook -----');
    console.log('Raw body:', req.body);

    let payload;
    try {
      payload = JSON.parse(req.body);
    } catch (err) {
      console.error('Failed to parse JSON body:', err.message);
      return; // Stop if body isn't valid JSON
    }

    try {
      await syncDuplicateSkusFromInventoryLevelUpdate(payload);
    } catch (err) {
      console.error('Error during inventory sync:', err);
    }
  }
);

// Simple home page
app.get('/', (req, res) => {
  res.send('OYUNA Duplicate SKU Inventory Sync app is running.');
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`App listening on port ${PORT}`);
});
