<template>
    <main class="auth-page">
        <form class="card form wide" @submit.prevent="submit">
            <h1>Practitioner application</h1>
            <label>Name<input v-model="form.applicantName" required /></label>
            <label
                >Email<input v-model="form.email" type="email" required
            /></label>
            <label>Job title<input v-model="form.jobTitle" required /></label>
            <label
                >Organization
                <select v-model="form.organizationId" required>
                    <option value="" disabled>Select an organization</option>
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
                >Affiliation evidence<textarea
                    v-model="form.affiliationEvidence"
                    rows="5"
                    required
                />
            </label>
            <p v-if="message" class="success">{{ message }}</p>
            <p v-if="error" class="error">{{ error }}</p>
            <button :disabled="busy">
                {{ busy ? 'Submitting…' : 'Submit application' }}
            </button>
            <RouterLink to="/login">Back to sign in</RouterLink>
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
        message.value = (await submitApplication(form)).message;
    } catch (reason) {
        error.value = reason.message;
    } finally {
        busy.value = false;
    }
}
</script>
