import { ref } from 'vue';
// Prototype drafts stay in this tab's memory and are cleared at logout.
export const drafts = ref([]);
export const clearDrafts = () => {
    drafts.value = [];
};
