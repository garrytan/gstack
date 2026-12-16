### Fixed
- **Diagram verification Gantt test stability:** Disabled Mermaid's wall-clock `todayMarker` in the Gantt verification fixture so diagram verification tests stay deterministic across calendar dates instead of flagging the moving current-date line outside the chart bounds.
