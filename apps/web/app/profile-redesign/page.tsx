'use client';

import { useState } from 'react';
import { Icon } from '../../components/Icon';
import s from './profile-redesign.module.css';

interface Profile {
  fullName: string;
  firstName: string;
  lastName: string;
  email: string;
  phone?: string;
  city?: string;
  region?: string;
  country?: string;
}

const demoProfile: Profile = {
  fullName: 'Himani Prasad',
  firstName: 'Himani',
  lastName: 'Prasad',
  email: 'himani@example.com',
  phone: '+91 98765 43210',
  city: 'Bangalore',
  region: 'Karnataka',
  country: 'India',
};

interface Resume {
  id: string;
  filename: string;
  size: string;
  isDefault: boolean;
}

const demoResume: Resume = {
  id: '1',
  filename: 'Himani_FSE.pdf',
  size: '245 KB',
  isDefault: true,
};

export default function ProfileRedesignPage() {
  const [profile, setProfile] = useState<Profile>(demoProfile);
  const [resume, setResume] = useState<Resume>(demoResume);
  const [editingName, setEditingName] = useState(false);
  const [editingContact, setEditingContact] = useState(false);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved'>('idle');

  const handleSave = () => {
    setSaveStatus('saving');
    setTimeout(() => {
      setSaveStatus('saved');
      setTimeout(() => setSaveStatus('idle'), 2000);
    }, 1000);
  };

  const handleAutofill = () => {
    console.log('Autofill from resume');
    // Implement autofill logic
  };

  const handleNameEdit = (field: keyof Profile, value: string) => {
    setProfile((prev) => ({ ...prev, [field]: value }));
  };

  return (
    <div className={s.container}>
      {/* Header */}
      <header className={s.header}>
        <div className={s.headerContent}>
          <h1 className={s.pageTitle}>Profile</h1>
          <p className={s.pageSubtitle}>
            What every application is filled from
          </p>
        </div>
        <div className={s.statusBadge}>
          <Icon name="checkCircle" size={16} />
          <span>Profile is complete</span>
        </div>
      </header>

      {/* Resume Section */}
      <section className={s.section}>
        <div className={s.sectionHeader}>
          <div className={s.sectionTitle}>
            <Icon name="text" size={20} />
            <h2>Resume</h2>
          </div>
        </div>

        <div className={s.resumeCard}>
          <div className={s.resumeIcon}>
            <Icon name="text" size={24} />
          </div>
          <div className={s.resumeInfo}>
            <div className={s.resumeFilename}>{resume.filename}</div>
            <div className={s.resumeMeta}>
              <span className={s.resumeSize}>{resume.size}</span>
              <span className={s.resumeBadge}>
                <Icon name="star" size={12} />
                Used for applications
              </span>
            </div>
          </div>
          <button className={s.uploadButton}>
            <Icon name="upload" size={16} />
            Upload new
          </button>
        </div>
      </section>

      {/* Name Section */}
      <section className={s.section}>
        <div className={s.sectionHeader}>
          <div className={s.sectionTitle}>
            <Icon name="user" size={20} />
            <h2>Name</h2>
          </div>
          <button
            className={s.editButton}
            onClick={() => setEditingName(!editingName)}
          >
            <Icon name={editingName ? 'x' : 'save'} size={14} />
            {editingName ? 'Cancel' : 'Edit'}
          </button>
        </div>

        {editingName ? (
          <div className={s.editForm}>
            <div className={s.formRow}>
              <label className={s.formLabel}>
                <span>Full name</span>
                <input
                  type="text"
                  value={profile.fullName}
                  onChange={(e) => handleNameEdit('fullName', e.target.value)}
                  className={s.formInput}
                  placeholder="Enter your full name"
                />
              </label>
            </div>
            <div className={s.formRow}>
              <label className={s.formLabel}>
                <span>First name</span>
                <input
                  type="text"
                  value={profile.firstName}
                  onChange={(e) => handleNameEdit('firstName', e.target.value)}
                  className={s.formInput}
                  placeholder="First name"
                />
              </label>
              <label className={s.formLabel}>
                <span>Last name</span>
                <input
                  type="text"
                  value={profile.lastName}
                  onChange={(e) => handleNameEdit('lastName', e.target.value)}
                  className={s.formInput}
                  placeholder="Last name"
                />
              </label>
            </div>
            <div className={s.formActions}>
              <button
                className={s.saveButton}
                onClick={() => {
                  handleSave();
                  setEditingName(false);
                }}
              >
                Save changes
              </button>
            </div>
          </div>
        ) : (
          <div className={s.displayField}>
            <span className={s.fieldLabel}>Full name</span>
            <span className={s.fieldValue}>{profile.fullName}</span>
          </div>
        )}
      </section>

      {/* Contact Section */}
      <section className={s.section}>
        <div className={s.sectionHeader}>
          <div className={s.sectionTitle}>
            <Icon name="mail" size={20} />
            <h2>Contact</h2>
          </div>
          <button
            className={s.autofillButton}
            onClick={handleAutofill}
          >
            <Icon name="sparkles" size={14} />
            Autofill from resume
          </button>
        </div>

        {editingContact ? (
          <div className={s.editForm}>
            <div className={s.formRow}>
              <label className={s.formLabel}>
                <span>Email</span>
                <input
                  type="email"
                  value={profile.email}
                  onChange={(e) => setProfile((prev) => ({ ...prev, email: e.target.value }))}
                  className={s.formInput}
                  placeholder="you@example.com"
                />
              </label>
            </div>
            <div className={s.formRow}>
              <label className={s.formLabel}>
                <span>Phone</span>
                <input
                  type="tel"
                  value={profile.phone || ''}
                  onChange={(e) => setProfile((prev) => ({ ...prev, phone: e.target.value }))}
                  className={s.formInput}
                  placeholder="+91 98765 43210"
                />
              </label>
            </div>
            <div className={s.formActions}>
              <button
                className={s.saveButton}
                onClick={() => {
                  handleSave();
                  setEditingContact(false);
                }}
              >
                Save changes
              </button>
            </div>
          </div>
        ) : (
          <div className={s.contactFields}>
            <div className={s.displayField}>
              <span className={s.fieldLabel}>Email</span>
              <span className={s.fieldValue}>{profile.email}</span>
            </div>
            {profile.phone && (
              <div className={s.displayField}>
                <span className={s.fieldLabel}>Phone</span>
                <span className={s.fieldValue}>{profile.phone}</span>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Save Status */}
      <div className={s.saveStatus}>
        {saveStatus === 'saving' && (
          <span className={s.saving}>
            <Icon name="refresh" size={14} className="spin" />
            Saving…
          </span>
        )}
        {saveStatus === 'saved' && (
          <span className={s.saved}>
            <Icon name="check" size={14} />
            Saved automatically
          </span>
        )}
        {saveStatus === 'idle' && (
          <span className={s.idle}>Changes save automatically</span>
        )}
      </div>
    </div>
  );
}
