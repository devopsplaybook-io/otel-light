<template>
  <div class="trace-span-list">
    <div
      v-for="(span, index) of sortedTraceSpans"
      :key="span.spanId"
      class="span-bar-container"
      :class="{
        'span-error':
          span.rawSpan && span.rawSpan.status && span.rawSpan.status.code === 2,
      }"
    >
      <div
        v-if="span.parentSpanId && findParentIndex(span) !== -1"
        class="span-connector"
        :style="getConnectorStyle(span, index)"
      ></div>
      <div class="span-name">
        <i
          v-if="span.spanId == highlightSpanId"
          class="bi bi-arrow-right-circle"
        ></i>
        <kbd
          v-if="
            trace?.serviceName != span.serviceName ||
            trace?.serviceVersion != span.serviceVersion
          "
          class="span-service"
          >{{ span.serviceName }}:{{ span.serviceVersion }}</kbd
        >
        {{ span.name }}
        <small>({{ span.durationText }})</small>
        <i
          class="span-event-link bi bi-card-text"
          @click="showSpanDetails(span)"
        >
        </i>
      </div>
      <div
        class="span-bar"
        :style="{
          left: span.startPercent + '%',
          width: span.endPercent - span.startPercent + '%',
        }"
      ></div>
    </div>
    <dialog v-if="spanSelected" ref="eventsDialog" class="events-dialog">
      <article>
        <header>Span Details</header>
        <section>
          <kbd>trace.id: {{ spanSelected.rawSpan?.traceId }}</kbd>
          <kbd>span.id: {{ spanSelected.rawSpan?.spanId }}</kbd>
          <kbd
            v-for="(attribute, attributeIndex) of getSpanAttributes(
              spanSelected,
            )"
            :key="attributeIndex"
            >{{ attribute?.key }}: {{ formatAttributeValue(attribute) }}</kbd
          >
          <p v-if="getSpanEvents(spanSelected).length > 0">
            Events for Span:
          </p>
          <pre
            v-for="(event, index) in getSpanEvents(spanSelected)"
            :key="index"
            >{{ getSpanEventText(event) }}</pre
          >
          <p v-if="getSpanLogText(spanSelected)">Logs for Span:</p>
          <pre>{{ getSpanLogText(spanSelected) }}</pre>
        </section>
        <footer>
          <button @click="closeEventsDialog">Close</button>
        </footer>
      </article>
    </dialog>
  </div>
</template>

<script>
import { getDurationText } from "../services/Utils";

function buildSpanTree(spans) {
  const spanMap = {};
  spans.forEach((span) => {
    span.children = [];
    spanMap[span.spanId] = span;
  });
  const roots = [];
  spans.forEach((span) => {
    if (span.parentSpanId && spanMap[span.parentSpanId]) {
      spanMap[span.parentSpanId].children.push(span);
    } else {
      roots.push(span);
    }
  });
  function flatten(spanList) {
    let result = [];
    spanList
      .sort((a, b) => a.startTime - b.startTime)
      .forEach((span) => {
        result.push(span);
        if (span.children && span.children.length > 0) {
          result = result.concat(flatten(span.children));
        }
      });
    return result;
  }
  return flatten(roots);
}

export default {
  props: {
    trace: {
      type: Object,
      default: null,
    },
    traceSpans: {
      type: Object,
      default: null,
    },
    traceLogs: {
      type: Object,
      default: null,
    },
    highlightSpanId: {
      type: String,
      default: null,
    },
  },
  data() {
    return {
      durationText: "",
      spanSelected: null,
    };
  },
  computed: {
    sortedTraceSpans() {
      if (!this.traceSpans || !Array.isArray(this.traceSpans)) return [];
      const minTime = Math.min(
        ...this.traceSpans.map((span) => span.startTime),
      );
      const maxTime = Math.max(...this.traceSpans.map((span) => span.endTime));
      const timeRange = maxTime - minTime;
      const spans = this.traceSpans.map((span) => ({ ...span }));
      spans.forEach((span) => {
        if (timeRange > 0) {
          span.startPercent = (
            (100 * (span.startTime - minTime)) /
            timeRange
          ).toFixed(0);
          span.endPercent = ((100 * (span.endTime - minTime)) / timeRange).toFixed(
            0,
          );
          if (span.endPercent === span.startPercent) {
            span.endPercent = Number(span.endPercent) + 0.5;
          }
        } else {
          // Zero-width trace: avoid 0/0 percentages ("NaN").
          span.startPercent = "0";
          span.endPercent = "0";
        }
        span.durationText = getDurationText(span.endTime - span.startTime);
      });
      return buildSpanTree(spans);
    },
  },
  methods: {
    findParentIndex(span) {
      if (!span.parentSpanId) return -1;
      return this.sortedTraceSpans.findIndex(
        (s) => s.spanId === span.parentSpanId,
      );
    },
    getConnectorStyle(span, currentIndex) {
      const parentIndex = this.findParentIndex(span);
      if (parentIndex === -1) return {};
      const lineHeight = 1.5;
      const marginBottom = 0.5;
      const height = (currentIndex - parentIndex) * (lineHeight + marginBottom);
      return {
        left: `${span.startPercent}%`,
        height: height + "rem",
        top: -height + "rem",
      };
    },
    showSpanDetails(span) {
      this.spanSelected = span;
      this.$nextTick(() => {
        if (this.$refs.eventsDialog) {
          this.$refs.eventsDialog.showModal();
        }
      });
    },
    closeEventsDialog() {
      if (this.$refs.eventsDialog) {
        this.$refs.eventsDialog.close();
      }
      this.spanSelected = null;
    },
    getSpanAttributes(span) {
      const attributes = span?.rawSpan?.attributes;
      return Array.isArray(attributes) ? attributes : [];
    },
    getSpanEvents(span) {
      const events = span?.rawSpan?.events;
      return Array.isArray(events) ? events : [];
    },
    formatAttributeValue(attribute) {
      const value = attribute?.value;
      if (!value || typeof value !== "object") return "";
      for (const key of [
        "stringValue",
        "intValue",
        "doubleValue",
        "boolValue",
        "bytesValue",
      ]) {
        if (value[key] !== undefined && value[key] !== null) {
          return String(value[key]);
        }
      }
      if (value.arrayValue !== undefined) return JSON.stringify(value.arrayValue);
      if (value.kvlistValue !== undefined) {
        return JSON.stringify(value.kvlistValue);
      }
      return "";
    },
    getSpanEventText(event) {
      let text = (event?.name ?? "") + "\n";
      const attributes = Array.isArray(event?.attributes)
        ? event.attributes
        : [];
      for (const attribute of attributes) {
        text += `  ${attribute?.key}: ${this.formatAttributeValue(attribute)}\n`;
      }
      return text;
    },
    getSpanLogText(span) {
      if (!Array.isArray(this.traceLogs)) return "";
      let text = "";
      for (const log of this.traceLogs) {
        if (!log || log.spanId !== span?.spanId) {
          continue;
        }
        const timeText = Number.isFinite(log.time)
          ? new Date(log.time / 1_000_000).toISOString()
          : "unknown time";
        text += `${timeText}: ${log.logText ?? ""}\n`;
      }
      return text;
    },
  },
};
</script>
