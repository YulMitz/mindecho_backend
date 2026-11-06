<template>
    <main class="auth-page">
        <form class="card form wide" @submit.prevent="submit">
            <h1>申請教師帳號</h1>
            <label>姓名<input v-model="form.applicantName" required /></label>
            <label
                >電子郵件<input v-model="form.email" type="email" required
            /></label>
            <label>職稱<input v-model="form.jobTitle" required /></label>
            <label
                >所屬機構
                <select v-model="form.organizationId" required>
                    <option value="" disabled>請選擇所屬機構</option>
                    <option
                        v-for="org in organizations"
                        :key="org.id"
                        :value="org.id"
                    >
                        {{ org.name }}
                    </option>
                </select>
            </label>
            <label
                >任職證明說明<textarea
                    v-model="form.affiliationEvidence"
                    rows="5"
                    required
                />
            </label>
            <p v-if="message" class="success">{{ message }}</p>
            <p v-if="error" class="error">{{ error }}</p>
            <button :disabled="busy">
                {{ busy ? '送出中…' : '送出申請' }}
            </button>
            <RouterLink to="/login">回到登入</RouterLink>
        </form>
    </main>
</template>

<script setup>
import { onMounted, reactive, ref } from 'vue';
import { getPublicOrganizations, submitApplication } from '../api/admin.js';
const organizations = ref([]);
const form = reactive({
    applicantName: '',
    email: '',
    jobTitle: '',
    organizationId: '',
    affiliationEvidence: '',
});
const message = ref('');
const error = ref('');
const busy = ref(false);
onMounted(async () => {
    try {
        organizations.value =
            (await getPublicOrganizations()).organizations || [];
    } catch (reason) {
        error.value = reason.message;
    }
});
async function submit() {
    busy.value = true;
    error.value = '';
    try {
        await submitApplication(form);
        message.value = '申請已送出，請等候管理人員審核。';
    } catch (reason) {
        error.value = reason.message;
    } finally {
        busy.value = false;
    }
}
</script>
