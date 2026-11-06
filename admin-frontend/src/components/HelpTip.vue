<template>
    <span
        ref="anchor"
        class="help-tip"
        @mouseenter="show"
        @mouseleave="hideSoon"
        @focusin="show"
        @focusout="hide"
        @keydown.esc.stop="hide"
    >
        <button
            type="button"
            class="help-trigger"
            :aria-label="`${label}：說明`"
            :aria-expanded="open"
            :aria-describedby="open ? id : undefined"
            @click="show"
        >
            ?
        </button>
        <Teleport to="body">
            <span
                v-if="open"
                :id="id"
                ref="tooltip"
                class="help-content"
                :style="position"
                role="tooltip"
                @mouseenter="cancelHide"
                @mouseleave="hideSoon"
                >{{ text }}</span
            >
        </Teleport>
    </span>
</template>
<script setup>
import {
    ref,
    getCurrentInstance,
    nextTick,
    onMounted,
    onBeforeUnmount,
} from 'vue';
defineProps({
    label: { type: String, required: true },
    text: { type: String, required: true },
});
const open = ref(false),
    id = `help-${getCurrentInstance().uid}`;
const anchor = ref(null),
    tooltip = ref(null),
    position = ref({});
let timer;
const cancelHide = () => clearTimeout(timer);
function hide() {
    cancelHide();
    open.value = false;
}
function hideSoon() {
    cancelHide();
    timer = setTimeout(hide, 150);
}
function place() {
    if (!open.value || !anchor.value) return;
    const rect = anchor.value.getBoundingClientRect();
    const width = Math.min(290, window.innerWidth - 32);
    const height = tooltip.value?.getBoundingClientRect().height || 160;
    position.value = {
        position: 'fixed',
        zIndex: 100,
        width: `${width}px`,
        right: 'auto',
        bottom: 'auto',
        left: `${Math.max(16, Math.min(rect.right - width, window.innerWidth - width - 16))}px`,
        top: `${Math.max(16, Math.min(rect.bottom + 4 + height <= window.innerHeight - 16 ? rect.bottom + 4 : rect.top - height - 4, window.innerHeight - height - 16))}px`,
        maxHeight: 'calc(100dvh - 32px)',
        overflowY: 'auto',
    };
}
async function show() {
    cancelHide();
    open.value = true;
    await nextTick();
    place();
    // Re-measure after applying the viewport-constrained width.
    await nextTick();
    place();
}
onMounted(() => {
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
});
onBeforeUnmount(() => {
    cancelHide();
    window.removeEventListener('scroll', place, true);
    window.removeEventListener('resize', place);
});
</script>
