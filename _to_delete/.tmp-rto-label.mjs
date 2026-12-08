import { deriveShipmentStatusDisplay } from "./services/shipmentStatusDisplay.js";
for (const [s,c] of [["RTO In-Transit",""],["Return to Origin","RTO"],["RTO NDR","RTOUND"],["Returned",""],["RTO Delivered",""]])
  console.log(s, c, "=>", deriveShipmentStatusDisplay({ tracking_status: s, shipment_status: s, shipment_status_code: c, fulfillment_status: "rto" }));
