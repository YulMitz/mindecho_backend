<template>
    <div ref="chartHost" class="trend">
        <p v-if="!valid.length" class="empty compact">
            這段期間沒有可繪製的分數。缺少的資料不會當成 0 分。
        </p>
        <template v-else>
            <div v-if="!aggregate" class="chart-summary">
                <strong>{{ latest.value }} <small>分</small></strong
                ><span>{{ date(latest.date) }} 最近一次</span
                ><span class="badge neutral">{{ difference }}</span>
            </div>
            <svg
                class="trend-svg"
                :viewBox="`0 0 ${plotWidth} 250`"
                role="group"
                :aria-label="`${label}趨勢圖，可用 Tab 逐點查看，原始數據列於下方`"
            >
                <g v-for="tick in ticks" :key="tick">
                    <line
                        x1="48"
                        :x2="right"
                        :y1="y(tick)"
                        :y2="y(tick)"
                        class="grid-line"
                    />
                    <text x="32" :y="y(tick) + 5" text-anchor="end">
                        {{ tick }}
                    </text>
                </g>
                <polyline
                    v-for="(segment, i) in segments"
                    :key="i"
                    :points="segment"
                    class="trend-line"
                />
                <circle
                    v-for="point in valid"
                    :key="point.id"
                    :cx="x(point)"
                    :cy="y(point.value)"
                    r="6"
                    tabindex="0"
                    role="img"
                    :aria-label="describe(point)"
                    @focus="selected = point"
                    @blur="selected = null"
                    @mouseenter="selected = point"
                    @mouseleave="selected = null"
                    @click="selected = point"
                >
                    <title>
                        {{ describe(point) }}
                    </title>
                </circle>
                <text x="48" y="242">{{ date(points[0].date) }}</text>
                <text :x="right" y="242" text-anchor="end">
                    {{ date(points.at(-1).date) }}
                </text>
            </svg>
            <p class="chart-readout" aria-live="polite">
                {{
                    selected
                        ? describe(selected)
                        : '將滑鼠移到圓點、觸控點選，或用 Tab 鍵查看分數。'
                }}
            </p>
        </template>
    </div>
</template>
<script setup>
import { computed, ref, watch, onMounted, onBeforeUnmount } from 'vue';
import { date } from '../utils/presentation.js';
const props = defineProps({
    points: { type: Array, required: true },
    label: { type: String, required: true },
    aggregate: { type: Boolean, default: false },
});
const describe = (point) =>
    `${date(point.date, !props.aggregate)} · ${props.label}${props.aggregate ? '平均' : ''} ${point.value} 分${props.aggregate ? ` · ${point.participants} 位學生` : ''}`;
const selected = ref(null);
const chartHost = ref(null),
    plotWidth = ref(720);
const right = computed(() => plotWidth.value - 24);
let observer;
onMounted(() => {
    observer = new ResizeObserver(([entry]) => {
        if (entry.contentRect.width > 0)
            plotWidth.value = entry.contentRect.width;
    });
    observer.observe(chartHost.value);
});
onBeforeUnmount(() => observer?.disconnect());
watch(
    () => props.points,
    () => {
        selected.value = null;
    }
);
const valid = computed(() =>
    props.points.filter((point) => point.value !== null)
);
const latest = computed(() => valid.value.at(-1));
const ceiling = computed(() =>
    Math.max(
        4,
        Math.ceil(Math.max(...valid.value.map((p) => p.value), 0) / 4) * 4
    )
);
const floor = computed(() =>
    Math.min(
        0,
        Math.floor(Math.min(...valid.value.map((p) => p.value), 0) / 4) * 4
    )
);
const ticks = computed(() =>
    Array.from(
        { length: 5 },
        (_, i) => floor.value + ((ceiling.value - floor.value) * i) / 4
    )
);
const y = (value) =>
    208 - ((value - floor.value) / (ceiling.value - floor.value)) * 186;
const x = (point) => {
    const first = props.points[0].time,
        last = props.points.at(-1).time;
    return last === first
        ? (48 + right.value) / 2
        : 48 + ((point.time - first) / (last - first)) * (right.value - 48);
};
const segments = computed(() => {
    const groups = [[]];
    props.points.forEach((point) => {
        if (point.value === null) groups.push([]);
        else groups.at(-1).push(`${x(point)},${y(point.value)}`);
    });
    return groups
        .filter((group) => group.length > 1)
        .map((group) => group.join(' '));
});
const difference = computed(() => {
    if (valid.value.length < 2) return '僅有 1 筆，尚無法比較';
    const delta =
        Math.round((latest.value.value - valid.value.at(-2).value) * 10) / 10;
    return delta === 0
        ? '與前一次相同'
        : `較前一次${delta > 0 ? '增加' : '減少'} ${Math.abs(delta)} 分`;
});
</script>
