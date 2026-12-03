"""Regression checks for Django routes and the session-scoped Inbox flow."""
from unittest.mock import patch

from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import SimpleTestCase, override_settings

from .http import ApiError


@override_settings(ORIGIN='http://localhost:3000', LOCAL_PROVIDER=True)
class WorkspaceTests(SimpleTestCase):
    def get(self, path):
        return self.client.get(path, HTTP_HOST='localhost:3000')

    def post(self, path, payload, origin='http://localhost:3000'):
        return self.client.post(path, payload, content_type='application/json',
                                HTTP_ORIGIN=origin, HTTP_HOST='localhost:3000')

    def test_demo_serves_static_assets_and_source_backed_draft(self):
        self.assertEqual(self.get('/').status_code, 200)
        self.assertIn('javascript', self.get('/app.js')['content-type'])
        result = self.post('/api/agev0/demo/draft', {'commentId': 'team'})
        self.assertEqual(result.status_code, 200)
        self.assertIn('2–4 people', result.json()['text'])
        self.assertEqual(self.post('/api/agev0/demo/draft', {'commentId': 'travel'}).json()['status'], 'review')
        self.assertEqual(self.post('/api/agev0/demo/draft', {}, origin='http://other.test').status_code, 403)
        self.assertEqual(self.get('/api/inbox').status_code, 401)

    @patch('workspace.storage.enabled', return_value=False)
    @patch('workspace.drafting.model_provider', return_value=None)
    @patch('workspace.providers.available', return_value={'treg': True})
    @patch('workspace.providers.x_request', return_value={'data': {'id': '1', 'username': 'owner'}})
    def test_inbox_retrieves_older_root_and_sends_selected_draft(self, profile, availability, model, persistent):
        self.assertEqual(self.post('/api/treg/connect', {}).status_code, 200)
        original = {'id': '100', 'author_id': '1', 'conversation_id': '100', 'text': 'We are live in Delhi on 12 April.'}
        reply = {'id': '200', 'author_id': '2', 'conversation_id': '100', 'in_reply_to_user_id': '1',
                 'text': '@owner which location Delhi or Dubai?', 'referenced_tweets': [{'type': 'replied_to', 'id': '100'}]}

        def request_for(request, path, payload=None):
            if path.startswith('/tweets/search/recent'):
                return {'data': [reply], 'includes': {'users': [{'id': '2', 'username': 'visitor'}]}}
            if path.startswith('/tweets/100?'):
                return {'data': original}
            if path == '/tweets':
                self.assertEqual(payload['reply'], {'in_reply_to_tweet_id': '200'})
                return {'data': {'id': '300'}}
            raise AssertionError(path)

        with patch('workspace.inbox.request_for', side_effect=request_for):
            rows = self.get('/api/inbox?refresh=1').json()
            self.assertEqual([item['id'] for item in rows['threads']], ['public-100'])
            self.assertEqual(rows['threads'][0]['unread'], 1)
            result = self.post('/api/inbox/threads/public-100/draft', {'targetId': '200'}).json()
            self.assertIn('Delhi on 12 April', result['text'])
            sent = self.post('/api/inbox/threads/public-100/reply', {'targetId': '200', 'draftId': result['id'], 'text': result['text']})
            self.assertEqual(sent.status_code, 201)
            self.assertEqual(sent.json()['thread']['messages'][-1]['id'], '300')
            self.assertIn('agev0', sent.json()['thread']['messages'][-1])

    @patch('workspace.storage.enabled', return_value=False)
    @patch('workspace.providers.available', return_value={'treg': True})
    @patch('workspace.providers.x_request', return_value={'data': {'id': '1', 'username': 'owner'}})
    def test_publish_uploads_image_and_registers_post_in_inbox(self, profile, availability, persistent):
        self.assertEqual(self.post('/api/treg/connect', {}).status_code, 200)
        image = SimpleUploadedFile('sample.png', b'\x89PNG\r\n\x1a\n', content_type='image/png')
        with patch('workspace.providers.request_for', side_effect=[{'data': {'id': '400'}}, {'data': {'id': '100'}}]) as send:
            published = self.client.post('/api/publish', {'text': 'An event in Delhi', 'hashtags': '#events events', 'images': image},
                                         HTTP_ORIGIN='http://localhost:3000', HTTP_HOST='localhost:3000')
            self.assertEqual(published.status_code, 201)
            self.assertEqual(send.call_args_list[0].args[1], '/media/upload')
            self.assertEqual(send.call_args_list[1].args[2], {
                'text': 'An event in Delhi\n\n#events',
                'media': {'media_ids': ['400']},
            })
        result = self.get('/api/inbox?refresh=0').json()
        self.assertEqual(result['waiting'][0]['id'], '100')

    @patch('workspace.storage.enabled', return_value=False)
    @patch('workspace.providers.available', return_value={'treg': True})
    @patch('workspace.providers.x_request', return_value={'data': {'id': '1', 'username': 'owner'}})
    def test_reply_sync_reports_provider_billing(self, profile, availability, persistent):
        self.post('/api/treg/connect', {})
        with patch('workspace.inbox.request_for', side_effect=ApiError('Billing blocked.', 402, billing={'reason': 'Test fixture'})):
            result = self.get('/api/inbox?refresh=1').json()
        self.assertEqual(result['publicError'], 402)
        self.assertEqual(result['replyChecks'][0]['billing']['reason'], 'Test fixture')

    @patch('workspace.storage.enabled', return_value=False)
    @patch('workspace.providers.available', return_value={'treg': True})
    @patch('workspace.providers.x_request', return_value={'data': {'id': '1', 'username': 'owner'}})
    def test_socialbot_reviews_summons_and_prevents_repeat_sends(self, profile, availability, persistent):
        self.post('/api/treg/connect', {})
        search = {
            'data': [
                {'id': '801', 'author_id': '2', 'text': '@owner event details?',
                 'entities': {'mentions': [{'id': '1', 'username': 'owner'}]}},
                {'id': '802', 'author_id': '3', 'text': '#events'},
                {'id': '803', 'author_id': '4', 'text': '#events Can I join?',
                 'referenced_tweets': [{'type': 'quoted', 'id': '99'}]},
                {'id': '804', 'author_id': '1', 'text': '#events My post',
                 'referenced_tweets': [{'type': 'quoted', 'id': '99'}]},
                {'id': '805', 'author_id': '5', 'text': 'Retweeted @owner',
                 'entities': {'mentions': [{'id': '1', 'username': 'owner'}]},
                 'referenced_tweets': [{'type': 'retweeted', 'id': '99'}]},
            ],
            'includes': {'tweets': [{'id': '99', 'author_id': '1'}]},
        }
        with patch('workspace.providers.request_for', return_value=search) as upstream:
            rows = self.get('/api/socialbot/posts?q=%23events').json()['posts']
            self.assertIn('max_results=25', upstream.call_args.args[1])
        tickets = {row['id']: row['replyTicket'] for row in rows if 'replyTicket' in row}
        self.assertEqual(set(tickets), {'801', '803'})

        text = 'Event starts at 6 pm.'
        with patch('workspace.providers.reply_to_post', return_value='https://x.com/i/status/123') as send:
            unverified = self.post('/api/socialbot/reply', {'targetId': '802', 'text': text, 'replyTicket': tickets['801']})
            self.assertEqual(unverified.status_code, 403)
            self.assertEqual(send.call_count, 0)
            payload = {'targetId': '801', 'text': text, 'replyTicket': tickets['801']}
            self.assertEqual(self.post('/api/socialbot/reply', payload).json()['status'], 'sent')
            self.assertEqual(self.post('/api/socialbot/reply', payload).json()['status'], 'alreadySent')
            self.assertEqual(send.call_count, 1)

        with patch('workspace.providers.reply_to_post', side_effect=ApiError('Timeout.')) as send:
            payload = {'targetId': '803', 'text': text, 'replyTicket': tickets['803']}
            self.assertEqual(self.post('/api/socialbot/reply', payload).json()['status'], 'unconfirmed')
            self.assertEqual(self.post('/api/socialbot/reply', payload).json()['status'], 'unconfirmed')
            self.assertEqual(send.call_count, 1)
