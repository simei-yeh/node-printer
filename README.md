# CTP500 Node Printer

## Setup
1. Install node packages: `npm install`
2. Start server: `sudo node printer.js` — will autoconnect to printer via BLE

## Usage
- **Print:** `POST localhost:3000/print` with image file
- **Dry run:** `POST localhost:3000/dryrun` — lists details without printing
