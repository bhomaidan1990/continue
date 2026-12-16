# Providers dashboard

Config → **Providers** shows every configured provider as a card with
its models, where they run (local / cloud / remote badges), key
presence, configuration status, and recorded token usage. The design
borrows the provider health/quota/usage visualization idea from CCS,
adapted to data Continue actually has. There is no OAuth proxy, no
account pooling, and no automatic failover.

![Providers dashboard, dark theme](assets/providers-dashboard.png)

![Providers dashboard, light theme](assets/providers-dashboard-light.png)

## Data sources (only these)

- **Config**: the serialized models already in the GUI store. They
  carry `hasKey` and `configurationStatus` only — secret values are
  never sent to the GUI or shown. Cards group by provider + endpoint,
  so the same provider on a local port, an SSH tunnel, and a cloud API
  gets separate cards with the existing model-location badges.
- **Usage**: `stats/getProviderUsage` aggregates the existing local
  `tokens_generated` sqlite table per provider/model: all-time prompt
  and generated tokens, request count, last-used time, and a 14-day
  (UTC) daily series rendered as a sparkline plus a share-of-recorded-
  tokens bar. There is no second usage store.

## Honest unknowns

- **Health** is configuration status, not a live probe: a valid config
  reads "Configured — not probed"; a missing API key or env secret
  reads "Configuration incomplete".
- **Quota** is labelled unknown: providers do not report quota to
  Continue.
- **Cost** is labelled unknown: there is no pricing data, only
  recorded tokens.
- **Last error** is labelled not recorded: provider errors are not
  persisted.
- If the stats database cannot be read, usage is shown as unknown,
  never as zero.
- Usage is recorded by provider and model without an endpoint, so the
  same model configured on multiple endpoints shares one recorded
  total across its cards; the dashboard notes this when it happens.
- Recorded usage for provider/model pairs no longer in the config is
  listed separately instead of being dropped.

## Routing

The routing list is the chat models in config order, read-only, with
the selected model marked. Reordering is done by editing the config;
selecting a different model is done in the Models tab. Continue does
not fail over between providers automatically.
