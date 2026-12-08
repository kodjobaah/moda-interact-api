#!/usr/bin/env bash
export MODA_ENCRYPTION_KEYS_JSON='{"config-key-2026":"0ayWbzYmbhgmLvnvAM5aD7ECJ14rWTiSWEDHjnN1xwg=","dev-1":"0ayWbzYmbhgmLvnvAM5aD7ECJ14rWTiSWEDHjnN1xwg="}'
export MODA_ENCRYPTION_ACTIVE_KEY_ID=dev-1
export MODA_CONFIG_UNSEAL_ACTIVE_KEY_ID=dev-1
export MODA_CONFIG_UNSEAL_KEY='{"config-key-2026":"0ayWbzYmbhgmLvnvAM5aD7ECJ14rWTiSWEDHjnN1xwg=","dev-1":"0ayWbzYmbhgmLvnvAM5aD7ECJ14rWTiSWEDHjnN1xwg="}'
export MODA_WOOCOMMERCE_CONNECTION_MODE=local-development
export MODA_WOO_REST_READ_PUBLIC_ORIGIN="${MODA_WOO_REST_READ_PUBLIC_ORIGIN:-https://kinda-guest-warrior-quite.trycloudflare.com}"

PORT=3100 npm run dev 
