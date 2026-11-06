import { createRouter, createWebHashHistory } from 'vue-router';
import { hasSession } from '../api/client.js';

const router = createRouter({
    history: createWebHashHistory(),
    scrollBehavior(_to, _from, savedPosition) {
        return savedPosition || { top: 0 };
    },
    routes: [
        {
            path: '/notifications',
            component: () => import('../views/NotificationsView.vue'),
            meta: { requiresAuth: true },
        },
        {
            path: '/cases',
            component: () => import('../views/CasesView.vue'),
            meta: { requiresAuth: true },
        },
        {
            path: '/profile',
            component: () => import('../views/ProfileView.vue'),
            meta: { requiresAuth: true },
        },
        { path: '/:pathMatch(.*)*', redirect: '/' },
        { path: '/', redirect: () => (hasSession() ? '/users' : '/login') },
        { path: '/login', component: () => import('../views/LoginView.vue') },
        {
            path: '/apply',
            component: () => import('../views/ApplicationView.vue'),
        },
        {
            path: '/students',
            component: () => import('../views/StudentSearchView.vue'),
            meta: { requiresAuth: true },
        },
        {
            path: '/users',
            component: () => import('../views/UsersView.vue'),
            meta: { requiresAuth: true },
        },
        {
            path: '/users/:userId/metrics',
            component: () => import('../views/UserMetricsView.vue'),
            meta: { requiresAuth: true },
        },
    ],
});

router.beforeEach((to) => {
    if (to.meta.requiresAuth && !hasSession()) return '/login';
});

export default router;
