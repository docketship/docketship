mkdir -p tools
cat > tools/invoice.sh <<'SH'
#!/bin/sh
# Prints an invoice line. Called by the billing cron.
fn=format
node --input-type=module -e "const price = await import('./src/price.js'); console.log(price['$fn'](price.total(250, 5)))"
SH
chmod +x tools/invoice.sh
git add -A && git commit --quiet -m "chore: invoice tool"
